//! Liquidity Vault — сквозной проект курса (недели 8–13).
//!
//!  • неделя 8  — каркас: VaultConfig, share-mint, хранилище, UserPosition
//!  • неделя 9  — deposit: asset → vault, mint shares
//!  • неделя 10 — withdraw: burn shares, vault → user через CPI с подписью PDA
//!  • неделя 12 — swap_via_raydium: обмен токенов vault через Raydium CLMM с min_amount_out
//!  • неделя 13 — LP-позиция в CLMM: открыть, собрать комиссии, закрыть, переставить

use anchor_lang::prelude::*;

pub mod constants;
pub mod errors;
pub mod events;
pub mod instructions;
pub mod math;
pub mod raydium;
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

    /// Неделя 14: передать права админа другому кошельку.
    pub fn set_admin(ctx: Context<AdminOnly>, new_admin: Pubkey) -> Result<()> {
        set_admin_handler(ctx, new_admin)
    }

    /// Неделя 9: внести `amount` asset-токенов и получить shares.
    pub fn deposit(ctx: Context<Deposit>, amount: u64) -> Result<()> {
        deposit_handler(ctx, amount)
    }

    /// Неделя 10: сжечь `shares` и получить свои asset-токены обратно.
    pub fn withdraw(ctx: Context<Withdraw>, shares: u64) -> Result<()> {
        withdraw_handler(ctx, shares)
    }

    /// Неделя 12: обменять токены vault через Raydium CLMM.
    /// `min_amount_out` — минимум на выходе (защита от slippage), должен быть > 0.
    pub fn swap_via_raydium<'info>(
        ctx: Context<'info, SwapViaRaydium<'info>>,
        amount_in: u64,
        min_amount_out: u64,
    ) -> Result<()> {
        swap_via_raydium_handler(ctx, amount_in, min_amount_out)
    }

    /// Неделя 13: открыть позицию vault в CLMM-пуле в диапазоне [tick_lower, tick_upper).
    /// liquidity = 0 + base_flag = Some(true) → Raydium сам посчитает ликвидность из amount_0_max.
    #[allow(clippy::too_many_arguments)]
    pub fn open_lp_position<'info>(
        ctx: Context<'info, OpenLp<'info>>,
        tick_lower: i32,
        tick_upper: i32,
        tick_array_lower_start: i32,
        tick_array_upper_start: i32,
        liquidity: u128,
        amount_0_max: u64,
        amount_1_max: u64,
        base_flag: Option<bool>,
    ) -> Result<()> {
        open_lp_position_handler(
            ctx,
            tick_lower,
            tick_upper,
            tick_array_lower_start,
            tick_array_upper_start,
            liquidity,
            amount_0_max,
            amount_1_max,
            base_flag,
        )
    }

    /// Неделя 13: собрать комиссии позиции (ликвидность не трогаем).
    pub fn collect_lp_fees<'info>(ctx: Context<'info, ManageLp<'info>>) -> Result<()> {
        collect_lp_fees_handler(ctx)
    }

    /// Неделя 13: закрыть позицию (вся ликвидность + комиссии → vault, NFT сжигается).
    /// only_if_out_of_range = true — для ребалансировки: закроет, только если цена вышла из диапазона.
    pub fn close_lp_position<'info>(
        ctx: Context<'info, ManageLp<'info>>,
        amount_0_min: u64,
        amount_1_min: u64,
        only_if_out_of_range: bool,
    ) -> Result<()> {
        close_lp_position_handler(ctx, amount_0_min, amount_1_min, only_if_out_of_range)
    }
}
