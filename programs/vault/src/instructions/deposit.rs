//! Неделя 9 — депозит: пользователь вносит asset-токены и получает share-токены.

use anchor_lang::prelude::*;
use anchor_spl::{
    associated_token::AssociatedToken,
    token_interface::{self, Mint, MintTo, TokenAccount, TokenInterface, TransferChecked},
};

use crate::{
    constants::*,
    errors::VaultError,
    events::Deposited,
    math::shares_for_deposit,
    state::{UserPosition, VaultConfig},
};

#[derive(Accounts)]
pub struct Deposit<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,

    #[account(
        mut,
        seeds = [VAULT_SEED, asset_mint.key().as_ref()],
        bump = vault.bump,
        has_one = asset_mint,
        has_one = share_mint,
        has_one = vault_token_account,
    )]
    pub vault: Box<Account<'info, VaultConfig>>,

    /// CHECK: PDA-подписант vault, проверяется по seeds.
    #[account(seeds = [AUTHORITY_SEED, vault.key().as_ref()], bump = vault.authority_bump)]
    pub vault_authority: UncheckedAccount<'info>,

    #[account(mint::token_program = token_program)]
    pub asset_mint: Box<InterfaceAccount<'info, Mint>>,

    #[account(mut)]
    pub share_mint: Box<InterfaceAccount<'info, Mint>>,

    #[account(mut)]
    pub vault_token_account: Box<InterfaceAccount<'info, TokenAccount>>,

    /// Откуда списываем: токен-аккаунт пользователя с asset-токенами.
    #[account(
        mut,
        token::mint = asset_mint,
        token::authority = owner,
        token::token_program = token_program
    )]
    pub user_asset_account: Box<InterfaceAccount<'info, TokenAccount>>,

    /// Куда выпускаем доли: ATA пользователя для share-токена (создастся при первом депозите).
    #[account(
        init_if_needed,
        payer = owner,
        associated_token::mint = share_mint,
        associated_token::authority = owner,
        associated_token::token_program = token_program
    )]
    pub user_share_account: Box<InterfaceAccount<'info, TokenAccount>>,

    /// PDA пользователя (создастся при первом депозите, если не открыт заранее).
    #[account(
        init_if_needed,
        payer = owner,
        space = 8 + UserPosition::INIT_SPACE,
        seeds = [POSITION_SEED, vault.key().as_ref(), owner.key().as_ref()],
        bump
    )]
    pub position: Box<Account<'info, UserPosition>>,

    pub token_program: Interface<'info, TokenInterface>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

pub fn deposit_handler(ctx: Context<Deposit>, amount: u64) -> Result<()> {
    let vault = &ctx.accounts.vault;
    require!(!vault.paused, VaultError::VaultPaused);
    require!(amount > 0, VaultError::ZeroAmount);

    let new_total_assets = vault.total_assets.checked_add(amount).ok_or(VaultError::MathOverflow)?;
    require!(new_total_assets <= vault.deposit_cap, VaultError::DepositCapExceeded);

    // 1. Сколько shares положено за этот депозит
    let shares = shares_for_deposit(amount, vault.total_assets, vault.total_shares)?;
    require!(shares > 0, VaultError::ZeroShares);

    // 2. Пользователь переводит asset-токены в хранилище vault (подписывает сам пользователь)
    token_interface::transfer_checked(
        CpiContext::new(
            ctx.accounts.token_program.key(),
            TransferChecked {
                from: ctx.accounts.user_asset_account.to_account_info(),
                mint: ctx.accounts.asset_mint.to_account_info(),
                to: ctx.accounts.vault_token_account.to_account_info(),
                authority: ctx.accounts.owner.to_account_info(),
            },
        ),
        amount,
        ctx.accounts.asset_mint.decimals,
    )?;

    // 3. Vault выпускает shares пользователю — подписывает vault authority (PDA)
    let vault_key = vault.key();
    let bump = [vault.authority_bump];
    let signer: &[&[&[u8]]] = &[&[AUTHORITY_SEED, vault_key.as_ref(), &bump]];
    token_interface::mint_to(
        CpiContext::new_with_signer(
            ctx.accounts.token_program.key(),
            MintTo {
                mint: ctx.accounts.share_mint.to_account_info(),
                to: ctx.accounts.user_share_account.to_account_info(),
                authority: ctx.accounts.vault_authority.to_account_info(),
            },
            signer,
        ),
        shares,
    )?;

    // 4. Обновляем учёт
    let vault = &mut ctx.accounts.vault;
    vault.total_assets = new_total_assets;
    vault.total_shares = vault.total_shares.checked_add(shares).ok_or(VaultError::MathOverflow)?;

    let position = &mut ctx.accounts.position;
    if position.owner == Pubkey::default() {
        position.owner = ctx.accounts.owner.key();
        position.vault = vault.key();
        position.bump = ctx.bumps.position;
    }
    position.deposited = position.deposited.checked_add(amount).ok_or(VaultError::MathOverflow)?;
    position.shares = position.shares.checked_add(shares).ok_or(VaultError::MathOverflow)?;

    emit!(Deposited {
        vault: vault.key(),
        owner: position.owner,
        assets: amount,
        shares,
        total_assets: vault.total_assets,
        total_shares: vault.total_shares,
    });
    msg!("Депозит {} → {} shares", amount, shares);
    Ok(())
}
