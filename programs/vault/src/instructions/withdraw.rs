//! Неделя 10 — вывод: shares сжигаются, vault возвращает токены через Token program
//! с подписью PDA (invoke_signed / CpiContext::new_with_signer).

use anchor_lang::prelude::*;
use anchor_spl::{
    associated_token::AssociatedToken,
    token_interface::{self, Burn, Mint, TokenAccount, TokenInterface, TransferChecked},
};

use crate::{
    constants::*,
    errors::VaultError,
    events::Withdrawn,
    math::assets_for_shares,
    state::{UserPosition, VaultConfig},
};

#[derive(Accounts)]
pub struct Withdraw<'info> {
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

    /// Куда вернуть asset-токены (создастся, если у пользователя его нет).
    #[account(
        init_if_needed,
        payer = owner,
        associated_token::mint = asset_mint,
        associated_token::authority = owner,
        associated_token::token_program = token_program
    )]
    pub user_asset_account: Box<InterfaceAccount<'info, TokenAccount>>,

    #[account(
        mut,
        associated_token::mint = share_mint,
        associated_token::authority = owner,
        associated_token::token_program = token_program
    )]
    pub user_share_account: Box<InterfaceAccount<'info, TokenAccount>>,

    #[account(
        mut,
        seeds = [POSITION_SEED, vault.key().as_ref(), owner.key().as_ref()],
        bump = position.bump,
        has_one = owner @ VaultError::Unauthorized,
        has_one = vault,
    )]
    pub position: Box<Account<'info, UserPosition>>,

    pub token_program: Interface<'info, TokenInterface>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

pub fn withdraw_handler(ctx: Context<Withdraw>, shares: u64) -> Result<()> {
    require!(shares > 0, VaultError::ZeroAmount);
    require!(ctx.accounts.user_share_account.amount >= shares, VaultError::InsufficientShares);
    require!(ctx.accounts.position.shares >= shares, VaultError::InsufficientShares);

    let vault = &ctx.accounts.vault;
    // 1. Сколько asset-токенов положено за эти shares
    let assets = assets_for_shares(shares, vault.total_assets, vault.total_shares)?;
    require!(assets > 0, VaultError::ZeroAmount);
    require!(ctx.accounts.vault_token_account.amount >= assets, VaultError::InsufficientLiquidity);

    // 2. Сжигаем shares пользователя (подписывает пользователь — он владелец своих shares)
    token_interface::burn(
        CpiContext::new(
            ctx.accounts.token_program.key(),
            Burn {
                mint: ctx.accounts.share_mint.to_account_info(),
                from: ctx.accounts.user_share_account.to_account_info(),
                authority: ctx.accounts.owner.to_account_info(),
            },
        ),
        shares,
    )?;

    // 3. Vault возвращает токены: хранилищем владеет PDA, поэтому подпись через его seeds
    let vault_key = vault.key();
    let bump = [vault.authority_bump];
    let signer: &[&[&[u8]]] = &[&[AUTHORITY_SEED, vault_key.as_ref(), &bump]];
    token_interface::transfer_checked(
        CpiContext::new_with_signer(
            ctx.accounts.token_program.key(),
            TransferChecked {
                from: ctx.accounts.vault_token_account.to_account_info(),
                mint: ctx.accounts.asset_mint.to_account_info(),
                to: ctx.accounts.user_asset_account.to_account_info(),
                authority: ctx.accounts.vault_authority.to_account_info(),
            },
            signer,
        ),
        assets,
        ctx.accounts.asset_mint.decimals,
    )?;

    // 4. Обновляем учёт
    let vault = &mut ctx.accounts.vault;
    vault.total_assets = vault.total_assets.checked_sub(assets).ok_or(VaultError::MathOverflow)?;
    vault.total_shares = vault.total_shares.checked_sub(shares).ok_or(VaultError::MathOverflow)?;

    let position = &mut ctx.accounts.position;
    position.shares -= shares;
    position.deposited = position.deposited.saturating_sub(assets);

    emit!(Withdrawn {
        vault: vault.key(),
        owner: position.owner,
        assets,
        shares,
        total_assets: vault.total_assets,
        total_shares: vault.total_shares,
    });
    msg!("Вывод {} shares → {} токенов", shares, assets);
    Ok(())
}
