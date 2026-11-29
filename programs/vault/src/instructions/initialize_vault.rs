use anchor_lang::prelude::*;
use anchor_spl::{
    associated_token::AssociatedToken,
    token_interface::{Mint, TokenAccount, TokenInterface},
};

use crate::{constants::*, errors::VaultError, events::VaultInitialized, state::VaultConfig};

#[derive(Accounts)]
pub struct InitializeVault<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,

    /// Токен, который принимает vault.
    #[account(mint::token_program = token_program)]
    pub asset_mint: Box<InterfaceAccount<'info, Mint>>,

    #[account(
        init,
        payer = admin,
        space = 8 + VaultConfig::INIT_SPACE,
        seeds = [VAULT_SEED, asset_mint.key().as_ref()],
        bump
    )]
    pub vault: Box<Account<'info, VaultConfig>>,

    /// CHECK: PDA без данных — владелец токенов vault и подписант всех CPI.
    #[account(seeds = [AUTHORITY_SEED, vault.key().as_ref()], bump)]
    pub vault_authority: UncheckedAccount<'info>,

    /// Share-токен: decimals как у asset, выпускать может только vault authority (PDA).
    #[account(
        init,
        payer = admin,
        seeds = [SHARES_SEED, vault.key().as_ref()],
        bump,
        mint::decimals = asset_mint.decimals,
        mint::authority = vault_authority,
        mint::token_program = token_program
    )]
    pub share_mint: Box<InterfaceAccount<'info, Mint>>,

    /// Хранилище asset-токенов: ATA, владелец — vault authority (PDA).
    #[account(
        init,
        payer = admin,
        associated_token::mint = asset_mint,
        associated_token::authority = vault_authority,
        associated_token::token_program = token_program
    )]
    pub vault_token_account: Box<InterfaceAccount<'info, TokenAccount>>,

    pub token_program: Interface<'info, TokenInterface>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

pub fn initialize_vault_handler(ctx: Context<InitializeVault>, deposit_cap: u64) -> Result<()> {
    require!(deposit_cap > 0, VaultError::InvalidCap);

    let vault = &mut ctx.accounts.vault;
    vault.admin = ctx.accounts.admin.key();
    vault.asset_mint = ctx.accounts.asset_mint.key();
    vault.share_mint = ctx.accounts.share_mint.key();
    vault.vault_token_account = ctx.accounts.vault_token_account.key();
    vault.deposit_cap = deposit_cap;
    vault.total_assets = 0;
    vault.total_shares = 0;
    vault.paused = false;
    vault.bump = ctx.bumps.vault;
    vault.share_mint_bump = ctx.bumps.share_mint;
    vault.authority_bump = ctx.bumps.vault_authority;

    emit!(VaultInitialized {
        vault: vault.key(),
        asset_mint: vault.asset_mint,
        share_mint: vault.share_mint,
        admin: vault.admin,
    });
    msg!("Vault создан. asset={} share={}", vault.asset_mint, vault.share_mint);
    Ok(())
}
