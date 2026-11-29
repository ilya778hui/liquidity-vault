use anchor_lang::prelude::*;

use crate::{constants::*, errors::VaultError, state::VaultConfig};

#[derive(Accounts)]
pub struct AdminOnly<'info> {
    pub admin: Signer<'info>,

    #[account(
        mut,
        seeds = [VAULT_SEED, vault.asset_mint.as_ref()],
        bump = vault.bump,
        has_one = admin @ VaultError::Unauthorized
    )]
    pub vault: Account<'info, VaultConfig>,
}

pub fn set_paused_handler(ctx: Context<AdminOnly>, paused: bool) -> Result<()> {
    ctx.accounts.vault.paused = paused;
    msg!("paused = {}", paused);
    Ok(())
}

pub fn set_deposit_cap_handler(ctx: Context<AdminOnly>, deposit_cap: u64) -> Result<()> {
    require!(deposit_cap > 0, VaultError::InvalidCap);
    ctx.accounts.vault.deposit_cap = deposit_cap;
    msg!("deposit_cap = {}", deposit_cap);
    Ok(())
}
