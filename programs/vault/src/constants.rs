pub const VAULT_SEED: &[u8] = b"vault";
pub const SHARES_SEED: &[u8] = b"shares";
pub const POSITION_SEED: &[u8] = b"position";
/// PDA без данных, который владеет токенами vault и подписывает все CPI.
/// Он «системный» аккаунт, поэтому может ещё и платить SOL за аренду (нужно для Raydium).
pub const AUTHORITY_SEED: &[u8] = b"authority";

/// «Виртуальные» активы и доли: защищают первый депозит от inflation-атаки
/// (когда злоумышленник дарит vault токены, чтобы округлить чужие доли до нуля).
pub const VIRTUAL_ASSETS: u128 = 1;
pub const VIRTUAL_SHARES: u128 = 1;
