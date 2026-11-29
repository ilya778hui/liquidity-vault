/**
 * Печатает флаги для solana-test-validator: локальная сеть с копией Raydium CLMM
 * и нашего devnet-пула tILYA/tUSD (недели 12–13 тестируем бесплатно, без деплоя в devnet).
 *
 * Запуск (вкладка 2, из папки проекта):
 *   solana-test-validator --reset $(npx tsx scripts/localnet.ts)
 */
import fs from "fs";
import path from "path";
import { Connection, PublicKey } from "@solana/web3.js";
import {
  DEVNET_PROGRAM_ID,
  getPdaExBitmapAccount,
  getPdaTickArrayAddress,
  TickArrayUtil,
} from "@raydium-io/raydium-sdk-v2";

const CLMM = DEVNET_PROGRAM_ID.CLMM_PROGRAM_ID;

async function main() {
  const s = JSON.parse(fs.readFileSync(path.join(process.cwd(), "devnet.json"), "utf8"));
  if (!s.pool) throw new Error("Сначала создай пул: npx tsx scripts/week11.ts pool");
  const conn = new Connection(process.env.RPC_URL || "https://api.devnet.solana.com", "confirmed");
  const pool = new PublicKey(s.pool.id);
  const spacing: number = s.ammConfig.tickSpacing;

  // Tick arrays: все массивы, которые могут быть созданы (вокруг позиции и текущей цены)
  const starts = new Set<number>();
  const span = spacing * 60;
  const ticks = [s.position?.tickLower ?? 0, s.position?.tickUpper ?? 0, 0];
  for (const t of ticks) {
    const base = TickArrayUtil.getTickArrayStartIndex(t, spacing);
    for (let k = -3; k <= 3; k++) starts.add(base + k * span);
  }
  const tickArrays = [...starts].map((i) => getPdaTickArrayAddress(CLMM, pool, i).publicKey);

  const candidates = [
    new PublicKey(s.ammConfig.id),
    pool,
    new PublicKey(s.pool.vaultA),
    new PublicKey(s.pool.vaultB),
    new PublicKey(s.pool.observation),
    getPdaExBitmapAccount(CLMM, pool).publicKey,
    new PublicKey(s.tokenA.mint),
    new PublicKey(s.tokenB.mint),
    ...tickArrays,
  ];
  const infos = await conn.getMultipleAccountsInfo(candidates);
  const existing = candidates.filter((_, i) => infos[i] !== null);

  const args = ["--url", "devnet", "--clone-upgradeable-program", CLMM.toBase58()];
  for (const a of existing) args.push("--clone", a.toBase58());
  process.stdout.write(args.join(" ") + "\n");
  console.error(`(копируем программу Raydium и ${existing.length} аккаунтов из devnet)`);
}

main().catch((e) => {
  console.error("❌", e.message);
  process.exit(1);
});
