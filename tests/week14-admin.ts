import * as anchor from "@anchor-lang/core";
import { Program } from "@anchor-lang/core";
import { assert } from "chai";
import { createMint, getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { Vault } from "../target/types/vault";

describe("Неделя 14 — передача прав админа (для веб-интерфейса)", () => {
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);
  const program = anchor.workspace.vault as Program<Vault>;
  const conn = provider.connection;
  const { PublicKey, Keypair, LAMPORTS_PER_SOL } = anchor.web3;
  const admin = provider.wallet.publicKey;
  const payer = (provider.wallet as any).payer as anchor.web3.Keypair;
  const phantom = Keypair.generate(); // «кошелёк в браузере»
  const pda = (seeds: Buffer[]) => PublicKey.findProgramAddressSync(seeds, program.programId)[0];
  let vault: anchor.web3.PublicKey;

  const expectError = async (p: Promise<unknown>, expected: RegExp) => {
    let err: any = null;
    try {
      await p;
    } catch (e: any) {
      err = e;
    }
    assert.isNotNull(err, `ожидалась ошибка ${expected}`);
    assert.match(String(err) + JSON.stringify(err?.logs ?? []), expected);
  };

  before(async () => {
    const sig = await conn.requestAirdrop(phantom.publicKey, LAMPORTS_PER_SOL);
    await conn.confirmTransaction(sig, "confirmed");
    const mint = await createMint(conn, payer, admin, null, 6);
    vault = pda([Buffer.from("vault"), mint.toBuffer()]);
    const authority = pda([Buffer.from("authority"), vault.toBuffer()]);
    await program.methods
      .initializeVault(new anchor.BN(1_000_000))
      .accountsPartial({
        admin,
        assetMint: mint,
        vault,
        vaultAuthority: authority,
        shareMint: pda([Buffer.from("shares"), vault.toBuffer()]),
        vaultTokenAccount: getAssociatedTokenAddressSync(mint, authority, true),
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .rpc();
  });

  it("set_admin: админ передаёт права другому кошельку", async () => {
    await program.methods.setAdmin(phantom.publicKey).accountsPartial({ admin, vault }).rpc();
    const v = await program.account.vaultConfig.fetch(vault);
    assert.ok(v.admin.equals(phantom.publicKey));
  });

  it("старый админ больше ничего не может → Unauthorized", async () => {
    await expectError(program.methods.setPaused(true).accountsPartial({ admin, vault }).rpc(), /Unauthorized/);
  });

  it("новый админ управляет vault и может вернуть права", async () => {
    await program.methods.setPaused(true).accountsPartial({ admin: phantom.publicKey, vault }).signers([phantom]).rpc();
    assert.isTrue((await program.account.vaultConfig.fetch(vault)).paused);
    await program.methods.setAdmin(admin).accountsPartial({ admin: phantom.publicKey, vault }).signers([phantom]).rpc();
    assert.ok((await program.account.vaultConfig.fetch(vault)).admin.equals(admin));
  });
});
