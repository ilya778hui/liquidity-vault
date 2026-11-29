use anchor_lang::prelude::*;

#[error_code]
pub enum VaultError {
    #[msg("Только админ может выполнить это действие")]
    Unauthorized,
    #[msg("Vault на паузе")]
    VaultPaused,
    #[msg("Лимит депозитов должен быть больше 0")]
    InvalidCap,
    #[msg("В позиции ещё есть shares")]
    PositionNotEmpty,
    #[msg("Сумма должна быть больше 0")]
    ZeroAmount,
    #[msg("Депозит превышает лимит vault")]
    DepositCapExceeded,
    #[msg("Слишком маленький депозит: получилось 0 shares")]
    ZeroShares,
    #[msg("Недостаточно shares")]
    InsufficientShares,
    #[msg("В vault недостаточно свободных токенов для вывода")]
    InsufficientLiquidity,
    #[msg("Переполнение при вычислении")]
    MathOverflow,
    #[msg("Не задан минимум на выходе (min_amount_out = 0) — swap без защиты от slippage запрещён")]
    SlippageNotSet,
    #[msg("Получено меньше минимума — превышен slippage")]
    SlippageExceeded,
    #[msg("Цена ещё внутри диапазона позиции — переставлять не нужно")]
    PositionInRange,
    #[msg("Неверный диапазон тиков")]
    InvalidTickRange,
    #[msg("Аккаунт пула Raydium не распознан")]
    InvalidPoolAccount,
}
