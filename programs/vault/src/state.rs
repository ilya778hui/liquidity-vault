use anchor_lang::prelude::*;

/// Аккаунт настроек vault. PDA ["vault", asset_mint].
#[account]
#[derive(InitSpace)]
pub struct VaultConfig {
    pub admin: Pubkey,
    pub asset_mint: Pubkey,
    pub share_mint: Pubkey,
    pub vault_token_account: Pubkey,
    pub deposit_cap: u64,
    /// Сколько asset-токенов принадлежит вкладчикам (учёт vault).
    pub total_assets: u64,
    /// Сколько share-токенов выпущено.
    pub total_shares: u64,
    pub paused: bool,
    pub bump: u8,
    pub share_mint_bump: u8,
    /// bump для PDA ["authority", vault]
    pub authority_bump: u8,
}

/// Позиция пользователя (PDA пользователя). PDA ["position", vault, owner].
#[account]
#[derive(InitSpace)]
pub struct UserPosition {
    pub owner: Pubkey,
    pub vault: Pubkey,
    /// Сколько asset-токенов пользователь внёс (за всё время, минус выведенное).
    pub deposited: u64,
    /// Сколько shares у пользователя по учёту vault.
    pub shares: u64,
    pub bump: u8,
}

/// Неделя 13: позиция vault в CLMM-пуле Raydium. PDA ["lp", vault, nft_mint].
/// Сама позиция — это NFT (Token-2022) на счёте vault_authority + PersonalPosition у Raydium;
/// здесь vault запоминает, какая позиция его и в каком она диапазоне.
#[account]
#[derive(InitSpace)]
pub struct LpPosition {
    pub vault: Pubkey,
    pub pool: Pubkey,
    pub nft_mint: Pubkey,
    pub tick_lower: i32,
    pub tick_upper: i32,
    pub bump: u8,
}
