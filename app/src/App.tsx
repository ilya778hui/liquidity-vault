import { useCallback, useEffect, useMemo, useState } from "react";
import { PublicKey } from "@solana/web3.js";
import Decimal from "decimal.js";
import {
  CFG,
  closeLp,
  collectFees,
  deposit,
  explainError,
  explorerTx,
  fmt,
  loadSnapshot,
  openLp,
  phantom,
  previewAssets,
  previewShares,
  quoteSwap,
  rebalance,
  setPaused,
  toRaw,
  toUi,
  tILYA,
  tUSD,
  vaultSwap,
  withdraw,
  type LpView,
  type Snapshot,
} from "./chain";
import { RangeRuler } from "./RangeRuler";

type Log = { label: string; sig: string; at: Date };
const short = (k: PublicKey | string) => {
  const s = k.toString();
  return `${s.slice(0, 4)}…${s.slice(-4)}`;
};

export default function App() {
  const [user, setUser] = useState<PublicKey | null>(null);
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [logs, setLogs] = useState<Log[]>([]);

  const refresh = useCallback(async () => {
    try {
      setSnap(await loadSnapshot(user));
      setLoadError(null);
    } catch (e: any) {
      setLoadError(String(e?.message ?? e));
    }
  }, [user]);

  useEffect(() => {
    refresh();
    const id = setInterval(refresh, 8000);
    return () => clearInterval(id);
  }, [refresh]);

  useEffect(() => {
    const p = phantom();
    p?.on("accountChanged", (pk) => setUser((pk as PublicKey | null) ?? null));
  }, []);

  const connect = async () => {
    const p = phantom();
    if (!p) {
      setNotice({ kind: "err", text: "Phantom не найден. Установите расширение и обновите страницу." });
      return;
    }
    try {
      const { publicKey } = await p.connect();
      setUser(publicKey);
    } catch (e) {
      setNotice({ kind: "err", text: explainError(e) });
    }
  };

  /** Обёртка для любого действия: блокирует кнопки, пишет итог и обновляет данные */
  const run = async (label: string, action: () => Promise<string | string[]>) => {
    setBusy(label);
    setNotice(null);
    try {
      const sigs = [await action()].flat();
      setLogs((l) => [...sigs.map((sig) => ({ label, sig, at: new Date() })), ...l].slice(0, 12));
      setNotice({ kind: "ok", text: `${label}: готово` });
      await refresh();
    } catch (e) {
      setNotice({ kind: "err", text: explainError(e) });
    } finally {
      setBusy(null);
    }
  };

  const isAdmin = !!(user && snap && snap.admin.equals(user));
  const mainLp = snap?.lps[0];

  return (
    <div className="page">
      <header className="top">
        <div className="brand">
          <span className="brand-mark" aria-hidden />
          ILYA vault
        </div>
        <span className="net">Localnet · Raydium CLMM</span>
        {user ? (
          <button className="wallet" onClick={() => phantom()?.disconnect().then(() => setUser(null))}>
            {short(user)}
            {isAdmin && <em>админ</em>}
          </button>
        ) : (
          <button className="wallet primary" onClick={connect}>
            Подключить Phantom
          </button>
        )}
      </header>

      {loadError && !snap && (
        <section className="empty">
          <h2>Нет связи с vault</h2>
          <p>
            Сайт читает данные с локального валидатора <code>{CFG.rpc}</code>. Запустите его с копией Raydium, задеплойте
            программу и выполните настройку:
          </p>
          <pre>
            {`solana-test-validator --reset $(npx tsx scripts/localnet.ts)
anchor deploy
npx tsx scripts/week14-setup.ts <адрес Phantom>`}
          </pre>
          <p className="muted">{loadError}</p>
        </section>
      )}

      {snap && (
        <>
          <section className="hero">
            <div className="hero-price">
              <p className="hero-caption">
                {snap.pool.sym1} за 1 {snap.pool.sym0} в пуле Raydium
              </p>
              <h1>{fmt(snap.pool.price, 4)}</h1>
              <p className={`status ${mainLp ? (mainLp.inRange ? "in" : "out") : ""}`}>
                {!mainLp && "У vault нет позиции в пуле — средства лежат в хранилище"}
                {mainLp?.inRange && "Позиция vault в диапазоне и зарабатывает комиссии"}
                {mainLp && !mainLp.inRange && "Цена вышла из диапазона — позицию пора переставить"}
              </p>
            </div>
            <RangeRuler price={snap.pool.price} lps={snap.lps} sym0={snap.pool.sym0} sym1={snap.pool.sym1} />
            <p className="hero-legend">
              <span className="key needle-key" /> текущая цена
              <span className="key band-key in" /> позиция vault в диапазоне
              <span className="key band-key out" /> позиция вне диапазона
            </p>
          </section>

          <div className="grid">
            <UserPanel snap={snap} user={user} busy={busy} run={run} connect={connect} />
            <VaultPanel snap={snap} />
          </div>

          <StrategyPanel snap={snap} user={user} isAdmin={isAdmin} busy={busy} run={run} />

          {logs.length > 0 && (
            <section className="log">
              <h2>Ваши транзакции</h2>
              <ol>
                {logs.map((l) => (
                  <li key={l.sig}>
                    <time>{l.at.toLocaleTimeString("ru-RU")}</time>
                    <span>{l.label}</span>
                    <a href={explorerTx(l.sig)} target="_blank" rel="noreferrer">
                      {short(l.sig)}
                    </a>
                  </li>
                ))}
              </ol>
            </section>
          )}
        </>
      )}

      {notice && (
        <div className={`notice ${notice.kind}`} role="status">
          {notice.text}
          <button onClick={() => setNotice(null)} aria-label="Закрыть">
            ×
          </button>
        </div>
      )}
      {busy && <div className="busy">{busy}… подтвердите в Phantom</div>}

      <footer className="foot">
        Программа <code>{short(CFG.programId)}</code>, пул <code>{short(CFG.pool.id)}</code>. Учебный проект AlmaU, недели
        8–14.
      </footer>
    </div>
  );
}

// =================================================================== пользователь

type RunFn = (label: string, action: () => Promise<string | string[]>) => Promise<void>;

function UserPanel({
  snap,
  user,
  busy,
  run,
  connect,
}: {
  snap: Snapshot;
  user: PublicKey | null;
  busy: string | null;
  run: RunFn;
  connect: () => void;
}) {
  const [mode, setMode] = useState<"deposit" | "withdraw">("deposit");
  const [amount, setAmount] = useState("");
  const u = snap.user;
  const value = u ? u.shares.mul(snap.sharePrice) : new Decimal(0);

  const preview = useMemo(() => {
    const n = Number(amount);
    if (!amount || !(n > 0)) return null;
    const raw = toRaw(amount);
    return mode === "deposit"
      ? `Получите ${fmt(toUi(previewShares(raw, snap)), 6)} shares`
      : `Получите ${fmt(toUi(previewAssets(raw, snap)), 6)} ${CFG.tokenA.symbol}`;
  }, [amount, mode, snap]);

  const max = mode === "deposit" ? u?.ilya : u?.shares;
  const tooMuch = !!(max && amount && new Decimal(amount || 0).gt(max));

  return (
    <section className="panel">
      <h2>Ваша доля</h2>
      {!user ? (
        <div className="connect-cta">
          <p>Подключите Phantom в режиме Localnet, чтобы внести {CFG.tokenA.symbol} и получить shares vault.</p>
          <button className="primary" onClick={connect}>
            Подключить Phantom
          </button>
        </div>
      ) : (
        <>
          <dl className="facts">
            <div>
              <dt>Shares</dt>
              <dd>{fmt(u?.shares ?? 0, 4)}</dd>
            </div>
            <div>
              <dt>Стоят сейчас</dt>
              <dd>
                {fmt(value, 4)} {CFG.tokenA.symbol}
              </dd>
            </div>
            <div>
              <dt>В кошельке</dt>
              <dd>
                {fmt(u?.ilya ?? 0)} {CFG.tokenA.symbol}
              </dd>
            </div>
            <div>
              <dt>SOL</dt>
              <dd>{fmt(u?.sol ?? 0, 3)}</dd>
            </div>
          </dl>

          <div className="tabs" role="tablist">
            <button role="tab" aria-selected={mode === "deposit"} onClick={() => (setMode("deposit"), setAmount(""))}>
              Внести
            </button>
            <button role="tab" aria-selected={mode === "withdraw"} onClick={() => (setMode("withdraw"), setAmount(""))}>
              Вывести
            </button>
          </div>

          <label className="field">
            <span>{mode === "deposit" ? `Сколько ${CFG.tokenA.symbol}` : "Сколько shares сжечь"}</span>
            <div className="input-row">
              <input
                inputMode="decimal"
                placeholder="0"
                value={amount}
                onChange={(e) => setAmount(e.target.value.replace(",", "."))}
              />
              <button type="button" className="ghost" onClick={() => setAmount(max ? max.toString() : "")}>
                Всё
              </button>
            </div>
          </label>
          <p className="hint">{tooMuch ? "Больше, чем у вас есть" : (preview ?? " ")}</p>

          <button
            className="primary wide"
            disabled={!!busy || !preview || tooMuch || (mode === "deposit" && snap.paused)}
            onClick={() =>
              run(mode === "deposit" ? "Депозит" : "Вывод", () =>
                mode === "deposit" ? deposit(user, amount) : withdraw(user, amount),
              ).then(() => setAmount(""))
            }
          >
            {mode === "deposit" ? `Внести ${CFG.tokenA.symbol}` : "Вывести"}
          </button>
          {mode === "deposit" && snap.paused && <p className="hint">Vault на паузе: депозиты закрыты, вывод работает.</p>}
        </>
      )}
    </section>
  );
}

// =================================================================== vault

function VaultPanel({ snap }: { snap: Snapshot }) {
  return (
    <section className="panel">
      <h2>Vault</h2>
      <dl className="facts">
        <div>
          <dt>Внесено вкладчиками</dt>
          <dd>
            {fmt(snap.totalAssets)} {CFG.tokenA.symbol}
          </dd>
        </div>
        <div>
          <dt>Выпущено shares</dt>
          <dd>{fmt(snap.totalShares)}</dd>
        </div>
        <div>
          <dt>Цена доли</dt>
          <dd>
            {fmt(snap.sharePrice, 6)} {CFG.tokenA.symbol}
          </dd>
        </div>
        <div>
          <dt>Свободно в хранилище</dt>
          <dd>
            {fmt(snap.vaultIlya)} {CFG.tokenA.symbol}
            <br />
            {fmt(snap.vaultUsd)} {CFG.tokenB.symbol}
          </dd>
        </div>
        <div>
          <dt>Позиций в пуле</dt>
          <dd>{snap.lps.length}</dd>
        </div>
        <div>
          <dt>Статус</dt>
          <dd className={snap.paused ? "warn" : ""}>{snap.paused ? "На паузе" : "Принимает депозиты"}</dd>
        </div>
      </dl>
      <p className="note">
        Вывод ограничен свободным остатком в хранилище: токены в позиции Raydium сначала нужно вернуть из пула.
      </p>
    </section>
  );
}

// =================================================================== стратегия

function StrategyPanel({
  snap,
  user,
  isAdmin,
  busy,
  run,
}: {
  snap: Snapshot;
  user: PublicKey | null;
  isAdmin: boolean;
  busy: string | null;
  run: RunFn;
}) {
  const [dir, setDir] = useState<"AtoB" | "BtoA">("AtoB");
  const [swapAmount, setSwapAmount] = useState("");
  const [slippage, setSlippage] = useState(1);
  const [quote, setQuote] = useState<{ out: string; min: string; impact: number } | null>(null);
  const [width, setWidth] = useState(1);
  const [lpAmount, setLpAmount] = useState("200");

  const input = dir === "AtoB" ? tILYA : tUSD;
  const [symIn, symOut] = dir === "AtoB" ? [CFG.tokenA.symbol, CFG.tokenB.symbol] : [CFG.tokenB.symbol, CFG.tokenA.symbol];

  useEffect(() => {
    setQuote(null);
    if (!(Number(swapAmount) > 0)) return;
    const t = setTimeout(() => {
      quoteSwap(input, swapAmount, slippage)
        .then((q) => setQuote({ out: fmt(toUi(q.expectedOut), 6), min: fmt(toUi(q.minOut), 6), impact: q.priceImpact }))
        .catch(() => setQuote(null));
    }, 350);
    return () => clearTimeout(t);
  }, [swapAmount, slippage, dir]);

  const locked = !isAdmin || !!busy;
  const admin = user!;

  return (
    <section className="strategy">
      <div className="strategy-head">
        <h2>Стратегия vault</h2>
        <p>
          {isAdmin
            ? "Вы админ vault: средства вкладчиков можно обменивать и размещать в пуле Raydium."
            : `Управлять стратегией может только админ vault (${short(snap.admin)}). Вам доступен просмотр.`}
        </p>
      </div>

      <div className="strategy-grid">
        <div className="block">
          <h3>Обмен через Raydium</h3>
          <div className="seg" role="radiogroup" aria-label="Направление">
            <button aria-pressed={dir === "AtoB"} onClick={() => setDir("AtoB")}>
              {CFG.tokenA.symbol} в {CFG.tokenB.symbol}
            </button>
            <button aria-pressed={dir === "BtoA"} onClick={() => setDir("BtoA")}>
              {CFG.tokenB.symbol} в {CFG.tokenA.symbol}
            </button>
          </div>
          <label className="field">
            <span>Сколько {symIn} из хранилища</span>
            <input inputMode="decimal" placeholder="0" value={swapAmount} onChange={(e) => setSwapAmount(e.target.value.replace(",", "."))} />
          </label>
          <div className="seg small" role="radiogroup" aria-label="Допустимое проскальзывание">
            {[0.5, 1, 3].map((s) => (
              <button key={s} aria-pressed={slippage === s} onClick={() => setSlippage(s)}>
                {s}%
              </button>
            ))}
          </div>
          <dl className="quote">
            <div>
              <dt>Ожидается</dt>
              <dd>{quote ? `${quote.out} ${symOut}` : "—"}</dd>
            </div>
            <div>
              <dt>Минимум (иначе откат)</dt>
              <dd>{quote ? `${quote.min} ${symOut}` : "—"}</dd>
            </div>
            <div>
              <dt>Влияние на цену</dt>
              <dd>{quote ? `${quote.impact}%` : "—"}</dd>
            </div>
          </dl>
          <button
            className="primary wide"
            disabled={locked || !quote}
            onClick={() => run("Обмен", () => vaultSwap(admin, input, swapAmount, slippage)).then(() => setSwapAmount(""))}
          >
            Обменять {symIn}
          </button>
        </div>

        <div className="block">
          <h3>Позиции в пуле</h3>
          {snap.lps.length === 0 && <p className="muted">Позиций нет. Откройте первую ниже — диапазон встанет вокруг текущей цены.</p>}
          <ul className="positions">
            {snap.lps.map((lp) => (
              <Position key={lp.address.toBase58()} lp={lp} snap={snap} locked={locked} admin={admin} run={run} lpAmount={lpAmount} />
            ))}
          </ul>

          <h3 className="sub">Новая позиция</h3>
          <div className="seg small" role="radiogroup" aria-label="Ширина диапазона">
            {[0.5, 1, 2, 5].map((w) => (
              <button key={w} aria-pressed={width === w} onClick={() => setWidth(w)}>
                ±{w}%
              </button>
            ))}
          </div>
          <label className="field">
            <span>
              Сколько {snap.pool.sym0} внести (второй токен — сколько потребуется, из хранилища)
            </span>
            <input inputMode="decimal" value={lpAmount} onChange={(e) => setLpAmount(e.target.value.replace(",", "."))} />
          </label>
          <button
            className="primary wide"
            disabled={locked || !(Number(lpAmount) > 0)}
            onClick={() => run("Открытие позиции", () => openLp(admin, snap, width, lpAmount))}
          >
            Открыть позицию ±{width}%
          </button>
        </div>
      </div>

      {isAdmin && (
        <button className="ghost pause" disabled={!!busy} onClick={() => run(snap.paused ? "Снятие паузы" : "Пауза", () => setPaused(admin, !snap.paused))}>
          {snap.paused ? "Снять паузу" : "Поставить vault на паузу"}
        </button>
      )}
    </section>
  );
}

function Position({
  lp,
  snap,
  locked,
  admin,
  run,
  lpAmount,
}: {
  lp: LpView;
  snap: Snapshot;
  locked: boolean;
  admin: PublicKey;
  run: RunFn;
  lpAmount: string;
}) {
  return (
    <li className={lp.inRange ? "in" : "out"}>
      <div className="pos-range">
        {fmt(lp.priceLower, 4)} – {fmt(lp.priceUpper, 4)}
        <small>
          тики {lp.tickLower}…{lp.tickUpper}, сейчас {snap.pool.tick}
        </small>
      </div>
      <span className="pos-state">{lp.inRange ? "в диапазоне" : "вне диапазона"}</span>
      <div className="pos-actions">
        <button className="ghost" disabled={locked} onClick={() => run("Сбор комиссий", () => collectFees(admin, snap, lp))}>
          Собрать комиссии
        </button>
        <button
          className="ghost"
          disabled={locked || lp.inRange}
          title={lp.inRange ? "Цена внутри диапазона — переставлять не нужно" : undefined}
          onClick={() => run("Перестановка позиции", () => rebalance(admin, snap, lp, lpAmount))}
        >
          Переставить
        </button>
        <button className="ghost danger" disabled={locked} onClick={() => run("Закрытие позиции", () => closeLp(admin, snap, lp, false))}>
          Закрыть
        </button>
      </div>
    </li>
  );
}
