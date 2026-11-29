//! Неделя 13 — позиция vault в CLMM-пуле Raydium:
//!   open_lp_position   — открыть позицию в диапазоне [tick_lower, tick_upper)
//!   collect_lp_fees    — собрать накопленные комиссии (decrease_liquidity_v2 с liquidity = 0)
//!   close_lp_position  — забрать всю ликвидность + комиссии и сжечь NFT позиции
//! «Переставить при выходе цены из диапазона» = close_lp_position(only_if_out_of_range = true)
//! + open_lp_position вокруг новой цены (см. scripts/week13.ts и тесты).
//!
//! Всё делает PDA `vault_authority`: он владеет токенами, NFT позиции и платит аренду
//! (поэтому на него заранее переводят немного SOL).

use anchor_lang::prelude::*;
use anchor_spl::{
    associated_token::AssociatedToken,
    token::Token,
    token_2022::Token2022,
    token_interface::{Mint, TokenAccount},
};

use crate::{
    constants::*,
    errors::VaultError,
    events::{LpClosed, LpFeesCollected, LpOpened},
    raydium::{self, ix, Acc, CLMM_PROGRAM_ID, MEMO_PROGRAM_ID},
    state::{LpPosition, VaultConfig},
};

// ======================================================================= open

#[derive(Accounts)]
pub struct OpenLp<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,

    #[account(has_one = admin @ VaultError::Unauthorized)]
    pub vault: Box<Account<'info, VaultConfig>>,

    /// CHECK: PDA vault — плательщик аренды и владелец NFT позиции.
    #[account(mut, seeds = [AUTHORITY_SEED, vault.key().as_ref()], bump = vault.authority_bump)]
    pub vault_authority: UncheckedAccount<'info>,

    #[account(
        init,
        payer = admin,
        space = 8 + LpPosition::INIT_SPACE,
        seeds = [LP_SEED, vault.key().as_ref(), position_nft_mint.key().as_ref()],
        bump
    )]
    pub lp_position: Box<Account<'info, LpPosition>>,

    /// Новый keypair — станет mint'ом NFT позиции (подписывает клиент).
    #[account(mut)]
    pub position_nft_mint: Signer<'info>,
    /// CHECK: ATA(vault_authority, nft_mint) в Token-2022, создаёт Raydium.
    #[account(mut)]
    pub position_nft_account: UncheckedAccount<'info>,

    /// CHECK: программа Raydium CLMM
    #[account(address = CLMM_PROGRAM_ID)]
    pub clmm_program: UncheckedAccount<'info>,
    /// CHECK: проверяет Raydium
    #[account(mut)]
    pub pool_state: UncheckedAccount<'info>,
    /// CHECK: проверяет Raydium
    pub protocol_position: UncheckedAccount<'info>,
    /// CHECK: проверяет Raydium (seeds)
    #[account(mut)]
    pub tick_array_lower: UncheckedAccount<'info>,
    /// CHECK: проверяет Raydium (seeds)
    #[account(mut)]
    pub tick_array_upper: UncheckedAccount<'info>,
    /// CHECK: создаёт Raydium, PDA ["position", nft_mint]
    #[account(mut)]
    pub personal_position: UncheckedAccount<'info>,

    #[account(mut, token::authority = vault_authority, token::mint = vault_0_mint)]
    pub token_account_0: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, token::authority = vault_authority, token::mint = vault_1_mint)]
    pub token_account_1: Box<InterfaceAccount<'info, TokenAccount>>,
    /// CHECK: хранилище пула, проверяет Raydium
    #[account(mut)]
    pub token_vault_0: UncheckedAccount<'info>,
    /// CHECK: хранилище пула, проверяет Raydium
    #[account(mut)]
    pub token_vault_1: UncheckedAccount<'info>,

    pub vault_0_mint: Box<InterfaceAccount<'info, Mint>>,
    pub vault_1_mint: Box<InterfaceAccount<'info, Mint>>,

    pub rent: Sysvar<'info, Rent>,
    pub system_program: Program<'info, System>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub token_program_2022: Program<'info, Token2022>,
    // remaining_accounts: [tick array bitmap extension] — нужен только для очень далёких тиков
}

#[allow(clippy::too_many_arguments)]
pub fn open_lp_position_handler<'info>(
    mut ctx: Context<'info, OpenLp<'info>>,
    tick_lower: i32,
    tick_upper: i32,
    tick_array_lower_start: i32,
    tick_array_upper_start: i32,
    liquidity: u128,
    amount_0_max: u64,
    amount_1_max: u64,
    base_flag: Option<bool>,
) -> Result<()> {
    let a = &ctx.accounts;
    require!(!a.vault.paused, VaultError::VaultPaused);
    require!(tick_lower < tick_upper, VaultError::InvalidTickRange);
    let (m0, m1) = raydium::pool_mints(&a.pool_state.to_account_info())?;
    require_keys_eq!(m0, a.vault_0_mint.key(), VaultError::InvalidPoolAccount);
    require_keys_eq!(m1, a.vault_1_mint.key(), VaultError::InvalidPoolAccount);

    let (before_0, before_1) = (a.token_account_0.amount, a.token_account_1.amount);

    let data = raydium::ix_data(
        ix::OPEN_POSITION_WITH_TOKEN22_NFT,
        (
            tick_lower,
            tick_upper,
            tick_array_lower_start,
            tick_array_upper_start,
            liquidity,
            amount_0_max,
            amount_1_max,
            false, // with_metadata: метаданные NFT не нужны
            base_flag,
        ),
    )?;

    let vault_key = a.vault.key();
    let bump = [a.vault.authority_bump];
    let signer: &[&[&[u8]]] = &[&[AUTHORITY_SEED, vault_key.as_ref(), &bump]];

    let auth = a.vault_authority.to_account_info();
    let accounts: Vec<Acc> = vec![
        (&auth, true, true), // payer
        (&auth, false, false), // position_nft_owner
        (a.position_nft_mint.as_ref(), true, true),
        (a.position_nft_account.as_ref(), true, false),
        (a.pool_state.as_ref(), true, false),
        (a.protocol_position.as_ref(), false, false),
        (a.tick_array_lower.as_ref(), true, false),
        (a.tick_array_upper.as_ref(), true, false),
        (a.personal_position.as_ref(), true, false),
        (a.token_account_0.as_ref().as_ref(), true, false),
        (a.token_account_1.as_ref().as_ref(), true, false),
        (a.token_vault_0.as_ref(), true, false),
        (a.token_vault_1.as_ref(), true, false),
        (a.rent.as_ref(), false, false),
        (a.system_program.as_ref(), false, false),
        (a.token_program.as_ref(), false, false),
        (a.associated_token_program.as_ref(), false, false),
        (a.token_program_2022.as_ref(), false, false),
        (a.vault_0_mint.as_ref().as_ref(), false, false),
        (a.vault_1_mint.as_ref().as_ref(), false, false),
    ];
    raydium::invoke_raydium(a.clmm_program.as_ref(), data, &accounts, ctx.remaining_accounts, signer)?;

    ctx.accounts.token_account_0.reload()?;
    ctx.accounts.token_account_1.reload()?;
    let bump_lp = ctx.bumps.lp_position;
    let a = &mut ctx.accounts;
    let spent_0 = before_0.saturating_sub(a.token_account_0.amount);
    let spent_1 = before_1.saturating_sub(a.token_account_1.amount);

    let lp = &mut a.lp_position;
    lp.vault = vault_key;
    lp.pool = a.pool_state.key();
    lp.nft_mint = a.position_nft_mint.key();
    lp.tick_lower = tick_lower;
    lp.tick_upper = tick_upper;
    lp.bump = bump_lp;

    emit!(LpOpened {
        vault: vault_key,
        pool: lp.pool,
        nft_mint: lp.nft_mint,
        tick_lower,
        tick_upper,
        amount_0: spent_0,
        amount_1: spent_1,
    });
    msg!("LP-позиция открыта [{}, {}): внесено {} / {}", tick_lower, tick_upper, spent_0, spent_1);
    Ok(())
}

// ============================================================= collect / close

#[derive(Accounts)]
pub struct ManageLp<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,

    #[account(has_one = admin @ VaultError::Unauthorized)]
    pub vault: Box<Account<'info, VaultConfig>>,

    /// CHECK: PDA vault — владелец NFT и получатель токенов
    #[account(mut, seeds = [AUTHORITY_SEED, vault.key().as_ref()], bump = vault.authority_bump)]
    pub vault_authority: UncheckedAccount<'info>,

    #[account(
        mut,
        seeds = [LP_SEED, vault.key().as_ref(), position_nft_mint.key().as_ref()],
        bump = lp_position.bump,
        has_one = vault,
    )]
    pub lp_position: Box<Account<'info, LpPosition>>,

    /// CHECK: mint NFT позиции (сверяется с lp_position через seeds)
    #[account(mut)]
    pub position_nft_mint: UncheckedAccount<'info>,
    /// CHECK: ATA NFT у vault_authority (Token-2022), проверяет Raydium
    #[account(mut)]
    pub position_nft_account: UncheckedAccount<'info>,
    /// CHECK: PersonalPosition Raydium
    #[account(mut)]
    pub personal_position: UncheckedAccount<'info>,

    /// CHECK: программа Raydium CLMM
    #[account(address = CLMM_PROGRAM_ID)]
    pub clmm_program: UncheckedAccount<'info>,
    /// CHECK: пул из lp_position
    #[account(mut, address = lp_position.pool @ VaultError::InvalidPoolAccount)]
    pub pool_state: UncheckedAccount<'info>,
    /// CHECK: проверяет Raydium
    pub protocol_position: UncheckedAccount<'info>,
    /// CHECK: проверяет Raydium
    #[account(mut)]
    pub token_vault_0: UncheckedAccount<'info>,
    /// CHECK: проверяет Raydium
    #[account(mut)]
    pub token_vault_1: UncheckedAccount<'info>,
    /// CHECK: проверяет Raydium
    #[account(mut)]
    pub tick_array_lower: UncheckedAccount<'info>,
    /// CHECK: проверяет Raydium
    #[account(mut)]
    pub tick_array_upper: UncheckedAccount<'info>,

    #[account(mut, token::authority = vault_authority, token::mint = vault_0_mint)]
    pub recipient_token_account_0: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, token::authority = vault_authority, token::mint = vault_1_mint)]
    pub recipient_token_account_1: Box<InterfaceAccount<'info, TokenAccount>>,

    pub vault_0_mint: Box<InterfaceAccount<'info, Mint>>,
    pub vault_1_mint: Box<InterfaceAccount<'info, Mint>>,

    pub token_program: Program<'info, Token>,
    pub token_program_2022: Program<'info, Token2022>,
    /// CHECK: Memo program
    #[account(address = MEMO_PROGRAM_ID)]
    pub memo_program: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

fn signer_seeds(vault: &Pubkey, bump: &[u8; 1]) -> [Vec<u8>; 3] {
    [AUTHORITY_SEED.to_vec(), vault.as_ref().to_vec(), bump.to_vec()]
}

/// CPI decrease_liquidity_v2: забирает `liquidity` (0 = только комиссии) + накопленные комиссии.
fn decrease<'info>(
    a: &ManageLp<'info>,
    remaining: &[AccountInfo<'info>],
    liquidity: u128,
    amount_0_min: u64,
    amount_1_min: u64,
) -> Result<()> {
    let data = raydium::ix_data(ix::DECREASE_LIQUIDITY_V2, (liquidity, amount_0_min, amount_1_min))?;
    let vault_key = a.vault.key();
    let seeds = signer_seeds(&vault_key, &[a.vault.authority_bump]);
    let seeds_ref: Vec<&[u8]> = seeds.iter().map(|s| s.as_slice()).collect();
    let auth = a.vault_authority.to_account_info();
    let accounts: Vec<Acc> = vec![
        (&auth, false, true), // nft_owner
        (a.position_nft_account.as_ref(), false, false),
        (a.personal_position.as_ref(), true, false),
        (a.pool_state.as_ref(), true, false),
        (a.protocol_position.as_ref(), false, false),
        (a.token_vault_0.as_ref(), true, false),
        (a.token_vault_1.as_ref(), true, false),
        (a.tick_array_lower.as_ref(), true, false),
        (a.tick_array_upper.as_ref(), true, false),
        (a.recipient_token_account_0.as_ref().as_ref(), true, false),
        (a.recipient_token_account_1.as_ref().as_ref(), true, false),
        (a.token_program.as_ref(), false, false),
        (a.token_program_2022.as_ref(), false, false),
        (a.memo_program.as_ref(), false, false),
        (a.vault_0_mint.as_ref().as_ref(), false, false),
        (a.vault_1_mint.as_ref().as_ref(), false, false),
    ];
    raydium::invoke_raydium(a.clmm_program.as_ref(), data, &accounts, remaining, &[&seeds_ref])
}

pub fn collect_lp_fees_handler<'info>(ctx: Context<'info, ManageLp<'info>>) -> Result<()> {
    let (b0, b1) = (ctx.accounts.recipient_token_account_0.amount, ctx.accounts.recipient_token_account_1.amount);
    decrease(&ctx.accounts, ctx.remaining_accounts, 0, 0, 0)?;

    ctx.accounts.recipient_token_account_0.reload()?;
    ctx.accounts.recipient_token_account_1.reload()?;
    let fees_0 = ctx.accounts.recipient_token_account_0.amount - b0;
    let fees_1 = ctx.accounts.recipient_token_account_1.amount - b1;
    emit!(LpFeesCollected {
        vault: ctx.accounts.vault.key(),
        nft_mint: ctx.accounts.position_nft_mint.key(),
        fees_0,
        fees_1,
    });
    msg!("Собраны комиссии: {} / {}", fees_0, fees_1);
    Ok(())
}

pub fn close_lp_position_handler<'info>(
    ctx: Context<'info, ManageLp<'info>>,
    amount_0_min: u64,
    amount_1_min: u64,
    only_if_out_of_range: bool,
) -> Result<()> {
    let a = &ctx.accounts;
    // Где сейчас цена? Диапазон позиции — [tick_lower, tick_upper)
    let tick = raydium::pool_tick_current(&a.pool_state.to_account_info())?;
    let out_of_range = tick < a.lp_position.tick_lower || tick >= a.lp_position.tick_upper;
    if only_if_out_of_range {
        require!(out_of_range, VaultError::PositionInRange);
    }

    let (b0, b1) = (a.recipient_token_account_0.amount, a.recipient_token_account_1.amount);

    // 1) забрать всю ликвидность (вместе с комиссиями)
    let liquidity = raydium::position_liquidity(&a.personal_position.to_account_info())?;
    if liquidity > 0 {
        decrease(a, ctx.remaining_accounts, liquidity, amount_0_min, amount_1_min)?;
    }

    // 2) закрыть позицию у Raydium: сжечь NFT, вернуть аренду на vault_authority
    let vault_key = a.vault.key();
    let seeds = signer_seeds(&vault_key, &[a.vault.authority_bump]);
    let seeds_ref: Vec<&[u8]> = seeds.iter().map(|s| s.as_slice()).collect();
    let auth = a.vault_authority.to_account_info();
    let accounts: Vec<Acc> = vec![
        (&auth, true, true), // nft_owner
        (a.position_nft_mint.as_ref(), true, false),
        (a.position_nft_account.as_ref(), true, false),
        (a.personal_position.as_ref(), true, false),
        (a.system_program.as_ref(), false, false),
        (a.token_program_2022.as_ref(), false, false), // NFT позиции — Token-2022
        (a.pool_state.as_ref(), true, false),
    ];
    raydium::invoke_raydium(
        a.clmm_program.as_ref(),
        raydium::ix_data(ix::CLOSE_POSITION, ())?,
        &accounts,
        &[],
        &[&seeds_ref],
    )?;

    ctx.accounts.recipient_token_account_0.reload()?;
    ctx.accounts.recipient_token_account_1.reload()?;
    let a = &ctx.accounts;
    let amount_0 = a.recipient_token_account_0.amount - b0;
    let amount_1 = a.recipient_token_account_1.amount - b1;
    emit!(LpClosed {
        vault: vault_key,
        nft_mint: a.position_nft_mint.key(),
        amount_0,
        amount_1,
        tick_current: tick,
        was_out_of_range: out_of_range,
    });
    msg!("LP-позиция закрыта (тик {}, вне диапазона: {}): {} / {}", tick, out_of_range, amount_0, amount_1);

    // 3) удалить запись о позиции, аренда — админу
    ctx.accounts.lp_position.close(ctx.accounts.admin.to_account_info())?;
    Ok(())
}
