//! Неделя 12 — swap из vault через CLMM Raydium с ограничением минимальной суммы (slippage).
//!
//! Токены vault лежат на счетах, которыми владеет PDA `vault_authority`.
//! Поэтому swap подписывает не пользователь, а сама программа (invoke_signed).
//! Запускать может только админ (стратегия vault), и только с `min_amount_out > 0`.
//! Защита от slippage двойная:
//!   1) `min_amount_out` передаётся в Raydium как `other_amount_threshold`;
//!   2) после CPI программа сама перечитывает баланс и проверяет, сколько реально пришло.

use anchor_lang::prelude::*;
use anchor_spl::{
    token::Token,
    token_2022::Token2022,
    token_interface::{Mint, TokenAccount},
};

use crate::{
    constants::*,
    errors::VaultError,
    events::Swapped,
    raydium::{self, ix, CLMM_PROGRAM_ID, MEMO_PROGRAM_ID},
    state::VaultConfig,
};

#[derive(Accounts)]
pub struct SwapViaRaydium<'info> {
    pub admin: Signer<'info>,

    #[account(has_one = admin @ VaultError::Unauthorized)]
    pub vault: Box<Account<'info, VaultConfig>>,

    /// CHECK: PDA-подписант vault (владелец всех токен-счетов vault).
    #[account(seeds = [AUTHORITY_SEED, vault.key().as_ref()], bump = vault.authority_bump)]
    pub vault_authority: UncheckedAccount<'info>,

    /// Откуда списываем — счёт vault.
    #[account(mut, token::authority = vault_authority, token::mint = input_vault_mint)]
    pub input_token_account: Box<InterfaceAccount<'info, TokenAccount>>,

    /// Куда получаем — тоже счёт vault (ATA vault_authority для второго токена).
    #[account(mut, token::authority = vault_authority, token::mint = output_vault_mint)]
    pub output_token_account: Box<InterfaceAccount<'info, TokenAccount>>,

    /// CHECK: программа Raydium CLMM (проверяем адрес).
    #[account(address = CLMM_PROGRAM_ID)]
    pub clmm_program: UncheckedAccount<'info>,
    /// CHECK: проверяет Raydium (amm_config пула)
    pub amm_config: UncheckedAccount<'info>,
    /// CHECK: проверяет Raydium
    #[account(mut)]
    pub pool_state: UncheckedAccount<'info>,
    /// CHECK: хранилище пула для входного токена, проверяет Raydium
    #[account(mut)]
    pub input_vault: UncheckedAccount<'info>,
    /// CHECK: хранилище пула для выходного токена, проверяет Raydium
    #[account(mut)]
    pub output_vault: UncheckedAccount<'info>,
    /// CHECK: проверяет Raydium
    #[account(mut)]
    pub observation_state: UncheckedAccount<'info>,

    pub input_vault_mint: Box<InterfaceAccount<'info, Mint>>,
    pub output_vault_mint: Box<InterfaceAccount<'info, Mint>>,

    pub token_program: Program<'info, Token>,
    pub token_program_2022: Program<'info, Token2022>,
    /// CHECK: Memo program
    #[account(address = MEMO_PROGRAM_ID)]
    pub memo_program: UncheckedAccount<'info>,
    // remaining_accounts: tick array bitmap extension + tick arrays (их подбирает клиент через SDK)
}

pub fn swap_via_raydium_handler<'info>(
    ctx: Context<'info, SwapViaRaydium<'info>>,
    amount_in: u64,
    min_amount_out: u64,
) -> Result<()> {
    require!(!ctx.accounts.vault.paused, VaultError::VaultPaused);
    require!(amount_in > 0, VaultError::ZeroAmount);
    // swap без защиты от slippage запрещён: иначе sandwich-атака заберёт всё
    require!(min_amount_out > 0, VaultError::SlippageNotSet);
    require!(ctx.accounts.input_token_account.amount >= amount_in, VaultError::InsufficientLiquidity);

    let a = &ctx.accounts;
    let balance_before = a.output_token_account.amount;

    // swap_v2(amount, other_amount_threshold, sqrt_price_limit_x64 = 0 (без лимита), is_base_input = true)
    let data = raydium::ix_data(ix::SWAP_V2, (amount_in, min_amount_out, 0u128, true))?;

    let vault_key = a.vault.key();
    let bump = [a.vault.authority_bump];
    let signer: &[&[&[u8]]] = &[&[AUTHORITY_SEED, vault_key.as_ref(), &bump]];

    raydium::invoke_raydium(
        &a.clmm_program.to_account_info(),
        data,
        &[
            (&a.vault_authority.to_account_info(), false, true), // payer = PDA vault (подпись программы)
            (&a.amm_config.to_account_info(), false, false),
            (&a.pool_state.to_account_info(), true, false),
            (&a.input_token_account.to_account_info(), true, false),
            (&a.output_token_account.to_account_info(), true, false),
            (&a.input_vault.to_account_info(), true, false),
            (&a.output_vault.to_account_info(), true, false),
            (&a.observation_state.to_account_info(), true, false),
            (&a.token_program.to_account_info(), false, false),
            (&a.token_program_2022.to_account_info(), false, false),
            (&a.memo_program.to_account_info(), false, false),
            (&a.input_vault_mint.to_account_info(), false, false),
            (&a.output_vault_mint.to_account_info(), false, false),
        ],
        ctx.remaining_accounts,
        signer,
    )?;

    // Проверяем результат сами — не доверяем на слово чужой программе
    ctx.accounts.output_token_account.reload()?;
    let received = ctx
        .accounts
        .output_token_account
        .amount
        .checked_sub(balance_before)
        .ok_or(VaultError::MathOverflow)?;
    require!(received >= min_amount_out, VaultError::SlippageExceeded);

    emit!(Swapped {
        vault: vault_key,
        input_mint: ctx.accounts.input_vault_mint.key(),
        output_mint: ctx.accounts.output_vault_mint.key(),
        amount_in,
        amount_out: received,
        min_amount_out,
    });
    msg!("Swap через Raydium: {} → {} (минимум {})", amount_in, received, min_amount_out);
    Ok(())
}
