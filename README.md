# Liquidity Vault — сквозной проект (недели 8–13)

DeFi-vault на Solana (Anchor 1.2): принимает токены пользователей, выдаёт share-токены (долю в vault),
а дальше размещает средства в CLMM-пуле Raydium.

| Неделя | Что сделано |
|---|---|
| 8 | каркас: `VaultConfig`, share-mint, хранилище, PDA пользователя |
| 9 | **deposit** — пользователь вносит asset-токены и получает share-токены |
| 10 | **withdraw** — shares сжигаются, vault возвращает токены через Token program с подписью PDA |
| 11–13 | Raydium CLMM: пул, swap, позиции *(в работе)* |

## Аккаунты

| Аккаунт | Адрес | Роль |
|---|---|---|
| `VaultConfig` | PDA `["vault", asset_mint]` | настройки и учёт: admin, cap, `total_assets`, `total_shares`, paused |
| vault authority | PDA `["authority", vault]` | **без данных**: владеет хранилищем, выпускает shares, подписывает все CPI |
| share-mint | PDA `["shares", vault]` | доля в vault, mint authority = vault authority |
| хранилище | ATA(vault authority, asset_mint) | где лежат токены вкладчиков |
| `UserPosition` | PDA `["position", vault, owner]` | сколько пользователь внёс и сколько у него shares |

Почему отдельный authority-PDA: аккаунт с данными (`VaultConfig`) не может платить SOL за аренду,
а Raydium требует, чтобы «плательщик» позиции одновременно владел токенами. PDA без данных умеет и то, и другое.

## Математика долей (как ERC-4626)

```text
deposit:  shares = amount × (total_shares + 1) / (total_assets + 1)
withdraw: assets = shares × (total_assets + 1) / (total_shares + 1)
```

- первый депозит идёт 1:1;
- округление всегда вниз — в пользу vault;
- «+1» (виртуальные доли) защищает от inflation-атаки на первый депозит.

## Как работает вывод (CPI с подписью PDA)

1. `burn` — пользователь сжигает свои shares (подписывает сам).
2. `transfer_checked` из хранилища пользователю — хранилищем владеет PDA, поэтому программа
   подписывает вызов Token program через `CpiContext::new_with_signer` с seeds `["authority", vault, bump]`.

## Тесты

```text
5 unit-тестов (Rust)       — математика долей, round-trip, защита от inflation-атаки
11 интеграционных (TS)     — init, депозиты 1:1, лимит, пауза, вывод, чужая позиция, полный вывод + close
```

## Запуск

```bash
solana-test-validator --reset            # отдельный терминал
npm install
anchor build
anchor test --skip-local-validator
cargo test -p vault                      # unit-тесты математики
```
