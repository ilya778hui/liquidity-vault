use anchor_lang::prelude::*;

#[event]
pub struct VaultInitialized {
    pub vault: Pubkey,
    pub asset_mint: Pubkey,
    pub share_mint: Pubkey,
    pub admin: Pubkey,
}

#[event]
pub struct Deposited {
    pub vault: Pubkey,
    pub owner: Pubkey,
    pub assets: u64,
    pub shares: u64,
    pub total_assets: u64,
    pub total_shares: u64,
}

#[event]
pub struct Withdrawn {
    pub vault: Pubkey,
    pub owner: Pubkey,
    pub assets: u64,
    pub shares: u64,
    pub total_assets: u64,
    pub total_shares: u64,
}

#[event]
pub struct Swapped {
    pub vault: Pubkey,
    pub input_mint: Pubkey,
    pub output_mint: Pubkey,
    pub amount_in: u64,
    pub amount_out: u64,
    pub min_amount_out: u64,
}

#[event]
pub struct LpOpened {
    pub vault: Pubkey,
    pub pool: Pubkey,
    pub nft_mint: Pubkey,
    pub tick_lower: i32,
    pub tick_upper: i32,
    pub amount_0: u64,
    pub amount_1: u64,
}

#[event]
pub struct LpFeesCollected {
    pub vault: Pubkey,
    pub nft_mint: Pubkey,
    pub fees_0: u64,
    pub fees_1: u64,
}

#[event]
pub struct LpClosed {
    pub vault: Pubkey,
    pub nft_mint: Pubkey,
    pub amount_0: u64,
    pub amount_1: u64,
    pub tick_current: i32,
    pub was_out_of_range: bool,
}
