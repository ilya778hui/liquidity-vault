//! Liquidity Vault — сквозной проект курса (недели 8–13).
//!
//!  • неделя 8  — каркас: VaultConfig, share-mint, хранилище, UserPosition
//!  • неделя 9  — deposit: asset → vault, mint shares
//!  • неделя 10 — withdraw: burn shares, vault → user через CPI с подписью PDA

use anchor_lang::prelude::*;

pub mod constants;
pub mod errors;
pub mod events;
pub mod instructions;
pub mod math;
pub mod state;

use instructions::*;

declare_id!("EUUptpZFjSa4LyWndFfqURtPjQJyigcRdmpSGdf7pUgs");

#[program]
pub mod vault {
    use super::*;

    pub fn initialize_vault(ctx: Context<InitializeVault>, deposit_cap: u64) -> Result<()> {
        initialize_vault_handler(ctx, deposit_cap)
    }

    pub fn open_position(ctx: Context<OpenPosition>) -> Result<()> {
        open_position_handler(ctx)
    }

    pub fn close_position(ctx: Context<ClosePosition>) -> Result<()> {
        close_position_handler(ctx)
    }

    pub fn set_paused(ctx: Context<AdminOnly>, paused: bool) -> Result<()> {
        set_paused_handler(ctx, paused)
    }

    pub fn set_deposit_cap(ctx: Context<AdminOnly>, deposit_cap: u64) -> Result<()> {
        set_deposit_cap_handler(ctx, deposit_cap)
    }

    /// Неделя 9: внести `amount` asset-токенов и получить shares.
    pub fn deposit(ctx: Context<Deposit>, amount: u64) -> Result<()> {
        deposit_handler(ctx, amount)
    }

    /// Неделя 10: сжечь `shares` и получить свои asset-токены обратно.
    pub fn withdraw(ctx: Context<Withdraw>, shares: u64) -> Result<()> {
        withdraw_handler(ctx, shares)
    }
}
