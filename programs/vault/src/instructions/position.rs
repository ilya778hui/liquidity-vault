use anchor_lang::prelude::*;

use crate::{
    constants::*,
    errors::VaultError,
    state::{UserPosition, VaultConfig},
};

#[derive(Accounts)]
pub struct OpenPosition<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,

    #[account(seeds = [VAULT_SEED, vault.asset_mint.as_ref()], bump = vault.bump)]
    pub vault: Account<'info, VaultConfig>,

    #[account(
        init,
        payer = owner,
        space = 8 + UserPosition::INIT_SPACE,
        seeds = [POSITION_SEED, vault.key().as_ref(), owner.key().as_ref()],
        bump
    )]
    pub position: Account<'info, UserPosition>,

    pub system_program: Program<'info, System>,
}

pub fn open_position_handler(ctx: Context<OpenPosition>) -> Result<()> {
    require!(!ctx.accounts.vault.paused, VaultError::VaultPaused);
    let position = &mut ctx.accounts.position;
    position.owner = ctx.accounts.owner.key();
    position.vault = ctx.accounts.vault.key();
    position.deposited = 0;
    position.shares = 0;
    position.bump = ctx.bumps.position;
    msg!("Позиция открыта для {}", position.owner);
    Ok(())
}

#[derive(Accounts)]
pub struct ClosePosition<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,

    #[account(seeds = [VAULT_SEED, vault.asset_mint.as_ref()], bump = vault.bump)]
    pub vault: Account<'info, VaultConfig>,

    #[account(
        mut,
        seeds = [POSITION_SEED, vault.key().as_ref(), owner.key().as_ref()],
        bump = position.bump,
        has_one = owner @ VaultError::Unauthorized,
        has_one = vault,
        close = owner
    )]
    pub position: Account<'info, UserPosition>,
}

pub fn close_position_handler(ctx: Context<ClosePosition>) -> Result<()> {
    require!(ctx.accounts.position.shares == 0, VaultError::PositionNotEmpty);
    msg!("Позиция закрыта");
    Ok(())
}
