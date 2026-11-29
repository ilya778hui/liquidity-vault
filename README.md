# Liquidity Vault — сквозной проект (недели 8–14)

DeFi-vault на Solana (Anchor 1.2): принимает токены пользователей, выдаёт share-токены (долю в vault),
а дальше размещает средства в CLMM-пуле Raydium.

| Неделя | Что сделано |
|---|---|
| 8 | каркас: `VaultConfig`, share-mint, хранилище, PDA пользователя |
| 9 | **deposit** — пользователь вносит asset-токены и получает share-токены |
| 10 | **withdraw** — shares сжигаются, vault возвращает токены через Token program с подписью PDA |
| 11 | свои тестовые токены **tILYA / tUSD** и CLMM-пул Raydium в devnet (`scripts/week11.ts`) |
| 12 | **swap_via_raydium** — обмен токенов vault через Raydium CLMM с `min_amount_out` (slippage) |
| 13 | **LP-позиция vault в CLMM**: открыть в диапазоне, собрать комиссии, закрыть, переставить при выходе цены |
| 14 | **Capstone**: веб-интерфейс `app/` с Phantom, `set_admin`, 26 тестов, этот README |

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

## Неделя 11 — токены и пул Raydium в devnet

Скрипт `scripts/week11.ts` (Raydium SDK v2, CLMM devnet `DRayAUgENGQBKVaX8owNhgzkEDyoHTGVEGHVJT1E9pfH`):

```bash
npx tsx scripts/week11.ts tokens      # 2 SPL-токена tILYA и tUSD, по 1 000 000 себе
npx tsx scripts/week11.ts pool        # CLMM-пул tILYA/tUSD, цена 1:1, комиссия 0.05%, tickSpacing 10
npx tsx scripts/week11.ts liquidity   # позиция ±10% от цены (10 000 tILYA + ~10 000 tUSD), NFT позиции
npx tsx scripts/week11.ts swap 100 A 1   # 100 tILYA → tUSD, slippage 1%
npx tsx scripts/week11.ts info        # цена, тик, ликвидность, в диапазоне ли позиция
```

Все адреса — в `devnet.json`. Пул: [`EohT2j2LtVAD87eZ8rqEGUXsKX8Z897F1e77SBrBWmJ2`](https://explorer.solana.com/address/EohT2j2LtVAD87eZ8rqEGUXsKX8Z897F1e77SBrBWmJ2?cluster=devnet).

## Неделя 12 — swap из vault через Raydium (CPI + slippage)

`swap_via_raydium(amount_in, min_amount_out)` — только админ, только если vault не на паузе.

1. Программа сама собирает инструкцию Raydium `swap_v2` (дискриминатор `sha256("global:swap_v2")[..8]` + Borsh-аргументы,
   см. `src/raydium.rs`) — без подключения тяжёлого крейта Raydium.
2. Токены vault принадлежат PDA `vault_authority`, поэтому вызов подписывается через `invoke_signed`.
3. Защита от slippage двойная: `min_amount_out` уходит в Raydium как `other_amount_threshold`,
   а после CPI программа перечитывает свой баланс и проверяет, сколько реально пришло (`SlippageExceeded`).
   `min_amount_out = 0` запрещён (`SlippageNotSet`) — иначе swap беззащитен перед sandwich-атакой.
4. Tick arrays и bitmap extension передаются в `remaining_accounts` — их подбирает клиент через SDK.

Учёт: `total_assets` меняется только при deposit/withdraw. Если стратегия потеряла на комиссиях,
вывод ограничен реальным балансом хранилища (`InsufficientLiquidity`) — это видно в тестах.

## Неделя 13 — позиция vault в CLMM-пуле

| Инструкция | Что делает (CPI в Raydium) |
|---|---|
| `open_lp_position(tick_lower, tick_upper, …, amount_0_max, amount_1_max, base_flag)` | `open_position_with_token22_nft` — NFT позиции получает `vault_authority`, он же платит аренду; создаётся запись `LpPosition` PDA `["lp", vault, nft_mint]` |
| `collect_lp_fees()` | `decrease_liquidity_v2(liquidity = 0)` — только комиссии, ликвидность остаётся |
| `close_lp_position(min_0, min_1, only_if_out_of_range)` | вся ликвидность + комиссии → vault (`decrease_liquidity_v2`), NFT сжигается (`close_position`), запись `LpPosition` удаляется |

**Ребалансировка** = `close_lp_position(…, only_if_out_of_range = true)` + `open_lp_position` вокруг новой цены.
Флаг проверяется в программе: она сама читает `tick_current` из аккаунта пула Raydium и сравнивает
с диапазоном позиции `[tick_lower, tick_upper)` — пока цена внутри, закрыть «для ребалансировки» нельзя (`PositionInRange`).

Аккаунты Raydium читаются без их крейта — по смещениям в данных (`src/raydium.rs`): `tick_current`, минты пула, ликвидность позиции.

**Тестирование без затрат SOL:** локальный валидатор с копией Raydium и нашего пула из devnet:

```bash
solana-test-validator --reset $(npx tsx scripts/localnet.ts)   # отдельный терминал
anchor test --skip-local-validator
```

## Неделя 14 — веб-интерфейс (`app/`)

Vite + React + TypeScript, кошелёк Phantom (режим Localnet), Anchor-клиент и Raydium SDK прямо в браузере.

- **Главный экран** — шкала цены пула: где цена сейчас и где диапазон позиции vault (в диапазоне / вне).
- **Ваша доля** — баланс, shares и их стоимость; «Внести» и «Вывести» с предпросмотром по той же формуле, что в программе.
- **Vault** — внесено вкладчиками, выпущено shares, цена доли, свободный остаток, статус паузы.
- **Стратегия** (только админ) — обмен через Raydium с котировкой, минимумом и влиянием на цену;
  позиции в пуле: собрать комиссии, переставить (если цена вышла), закрыть; новая позиция ±0,5…5 %; пауза.
- Ошибки программы показываются её же текстом (`SlippageNotSet`, `PositionInRange`, `InsufficientLiquidity`…).

`set_admin` (неделя 14) — передать права админа: vault создаёт CLI-кошелёк, а управлять из браузера нужно Phantom.

## Тесты

```text
5 unit-тестов (Rust)       — математика долей, round-trip, защита от inflation-атаки
10 интеграционных (TS)     — init, депозиты 1:1, лимит, пауза, вывод, чужая позиция, полный вывод + close
6 тестов недели 12 (TS)    — swap через Raydium: slippage, права админа, обмен туда-обратно, ликвидность
7 тестов недели 13 (TS)    — открыть позицию, права, PositionInRange, трейдер двигает цену, комиссии, ребалансировка, закрытие
3 теста недели 14 (TS)     — set_admin: передача прав, старый админ теряет доступ, возврат прав
```

## Запуск

```bash
# терминал 2 — локальная сеть с копией Raydium и пула tILYA/tUSD из devnet
solana-test-validator --reset $(npx tsx scripts/localnet.ts)

# терминал 1 — программа и тесты
npm install
anchor build
anchor test --skip-local-validator        # 26 интеграционных тестов
cargo test -p vault                      # 5 unit-тестов математики

# веб-интерфейс
npx tsx scripts/week14-setup.ts <АДРЕС_PHANTOM>   # SOL, токены, админ → Phantom, конфиг для сайта
cd app && npm install && npm run dev               # http://127.0.0.1:5173
```

Phantom: Настройки → Настройки разработчика → Режим Testnet → **Solana Localnet**.
