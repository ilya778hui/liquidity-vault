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
}
