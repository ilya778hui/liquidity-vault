/**
 * Неделя 14 — подготовка локальной сети для веб-интерфейса.
 *
 *   npx tsx scripts/week14-setup.ts <АДРЕС_PHANTOM>
 *
 * Что делает (на локальном валидаторе с клоном Raydium):
 *   1) 5 SOL на Phantom (airdrop) — на комиссии и аренду
 *   2) 10 000 tILYA и 10 000 tUSD на Phantom (минты наши — выпускаем сколько нужно)
 *   3) создаёт vault для tILYA, если его ещё нет; счёт vault для tUSD; 1 SOL на vault_authority
 *   4) передаёт права админа vault на Phantom (set_admin) — чтобы из браузера управлять стратегией
 *   5) пишет app/src/generated/config.json и копирует IDL — их читает сайт
 */
import fs from "fs";
import os from "os";
import path from "path";
import * as anchor from "@anchor-lang/core";
import {
  getAssociatedTokenAddressSync,
  getOrCreateAssociatedTokenAccount,
  mintTo,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";

const RPC = process.env.RPC_URL || "http://127.0.0.1:8899";
const { PublicKey, Keypair, Connection, LAMPORTS_PER_SOL, SystemProgram, Transaction } = anchor.web3;

async function main() {
  const phantomArg = process.argv[2];
  if (!phantomArg) {
    console.log("Использование: npx tsx scripts/week14-setup.ts <адрес Phantom>");
    process.exit(1);
  }
  const phantom = new PublicKey(phantomArg);
  const root = process.cwd();
  const devnet = JSON.parse(fs.readFileSync(path.join(root, "devnet.json"), "utf8"));
  const idl = JSON.parse(fs.readFileSync(path.join(root, "target/idl/vault.json"), "utf8"));

  const keyfile = process.env.WALLET || path.join(os.homedir(), ".config/solana/id.json");
  const cli = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(keyfile, "utf8"))));
  const conn = new Connection(RPC, "confirmed");
  const provider = new anchor.AnchorProvider(conn, new anchor.Wallet(cli), { commitment: "confirmed" });
  const program = new anchor.Program(idl, provider) as any;
  const pid: anchor.web3.PublicKey = program.programId;
  if (!(await conn.getAccountInfo(pid))) throw new Error(`Программа ${pid} не задеплоена — сначала: anchor deploy`);
  if (!(await conn.getAccountInfo(new PublicKey(devnet.pool.id))))
    throw new Error("Пула Raydium нет — запусти валидатор: solana-test-validator --reset $(npx tsx scripts/localnet.ts)");

  const tILYA = new PublicKey(devnet.tokenA.mint);
  const tUSD = new PublicKey(devnet.tokenB.mint);
  const pda = (seeds: Buffer[]) => PublicKey.findProgramAddressSync(seeds, pid)[0];
  const vault = pda([Buffer.from("vault"), tILYA.toBuffer()]);
  const shareMint = pda([Buffer.from("shares"), vault.toBuffer()]);
  const authority = pda([Buffer.from("authority"), vault.toBuffer()]);

  // 1) SOL
  const sig = await conn.requestAirdrop(phantom, 5 * LAMPORTS_PER_SOL);
  await conn.confirmTransaction(sig, "confirmed");
  console.log(`✅ 5 SOL → ${phantom.toBase58()}`);

  // 2) токены
  for (const [mint, sym] of [
    [tILYA, "tILYA"],
    [tUSD, "tUSD"],
  ] as const) {
    const acc = await getOrCreateAssociatedTokenAccount(conn, cli, mint, phantom);
    await mintTo(conn, cli, mint, acc.address, cli, 10_000 * 10 ** 6);
    console.log(`✅ 10 000 ${sym} → Phantom`);
  }

  // 3) vault
  if (!(await conn.getAccountInfo(vault))) {
    await program.methods
      .initializeVault(new anchor.BN(1_000_000).mul(new anchor.BN(10 ** 6)))
      .accountsPartial({
        admin: cli.publicKey,
        assetMint: tILYA,
        vault,
        vaultAuthority: authority,
        shareMint,
        vaultTokenAccount: getAssociatedTokenAddressSync(tILYA, authority, true),
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .rpc();
    console.log(`✅ vault создан: ${vault.toBase58()}`);
  } else {
    console.log(`ℹ️  vault уже есть: ${vault.toBase58()}`);
  }
  await getOrCreateAssociatedTokenAccount(conn, cli, tUSD, authority, true);
  if ((await conn.getBalance(authority)) < 0.5 * LAMPORTS_PER_SOL) {
    await provider.sendAndConfirm(
      new Transaction().add(SystemProgram.transfer({ fromPubkey: cli.publicKey, toPubkey: authority, lamports: LAMPORTS_PER_SOL })),
    );
    console.log("✅ 1 SOL → vault_authority (аренда за позиции Raydium)");
  }

  // 4) админ
  const cfg = await program.account.vaultConfig.fetch(vault);
  if (cfg.admin.equals(phantom)) {
    console.log("ℹ️  Phantom уже админ vault");
  } else if (cfg.admin.equals(cli.publicKey)) {
    await program.methods.setAdmin(phantom).accountsPartial({ admin: cli.publicKey, vault }).rpc();
    console.log("✅ админ vault → Phantom");
  } else {
    console.log(`⚠️  админ vault — ${cfg.admin.toBase58()}, передать не можем`);
  }

  // 5) конфиг для сайта
  const out = path.join(root, "app/src/generated");
  fs.mkdirSync(out, { recursive: true });
  fs.copyFileSync(path.join(root, "target/idl/vault.json"), path.join(out, "vault.json"));
  fs.writeFileSync(
    path.join(out, "config.json"),
    JSON.stringify(
      {
        rpc: RPC,
        programId: pid.toBase58(),
        vault: vault.toBase58(),
        assetMint: tILYA.toBase58(),
        tokenA: devnet.tokenA,
        tokenB: devnet.tokenB,
        pool: devnet.pool,
        ammConfig: devnet.ammConfig,
      },
      null,
      2,
    ) + "\n",
  );
  console.log("✅ app/src/generated/config.json и vault.json записаны");
  console.log("\nДальше: cd app && npm install && npm run dev");
}

main().catch((e) => {
  console.error("❌", e.message ?? e);
  process.exit(1);
});
