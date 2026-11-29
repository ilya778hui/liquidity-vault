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
