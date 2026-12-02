import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import { NftStakingCore } from "../target/types/nft_staking_core";
import { SystemProgram } from "@solana/web3.js";
import { MPL_CORE_PROGRAM_ID } from "@metaplex-foundation/mpl-core";
import { ASSOCIATED_TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { assert } from "chai";

const MILLISECONDS_PER_DAY = 86400000;
const POINTS_PER_STAKED_NFT_PER_DAY = 10_000_000;
const FREEZE_PERIOD_IN_DAYS = 7;
const TIME_TRAVEL_IN_DAYS = 8;
const BURN_BONUS_DAYS = 30;

describe("nft-staking-core", () => {
  // Configure the client to use the local cluster.
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);

  const program = anchor.workspace.nftStakingCore as Program<NftStakingCore>;

  // Generate a keypair for the collection
  const collectionKeypair = anchor.web3.Keypair.generate();

  // Find the update authority for the collection (PDA)
  const updateAuthority = anchor.web3.PublicKey.findProgramAddressSync(
    [Buffer.from("update_authority"), collectionKeypair.publicKey.toBuffer()],
    program.programId
  )[0];

  // Generate a keypair for the nft asset
  const nftKeypair = anchor.web3.Keypair.generate();

  // Find the config account (PDA)
  const config = anchor.web3.PublicKey.findProgramAddressSync(
    [Buffer.from("config"), collectionKeypair.publicKey.toBuffer()],
    program.programId
  )[0];

  // Find the rewards mint account (PDA)
  const rewardsMint = anchor.web3.PublicKey.findProgramAddressSync(
    [Buffer.from("rewards"), config.toBuffer()],
    program.programId
  )[0];

  // Rewards ATA of the test wallet
  const userRewardsAta = getAssociatedTokenAddressSync(rewardsMint, provider.wallet.publicKey, false, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID);

  // Accounts shared by unstake / claimRewards / burnStakedNft
  const rewardAccounts = () => ({
    user: provider.wallet.publicKey,
    updateAuthority,
    config,
    rewardsMint,
    userRewardsAta,
    nft: nftKeypair.publicKey,
    collection: collectionKeypair.publicKey,
    mplCoreProgram: MPL_CORE_PROGRAM_ID,
    systemProgram: SystemProgram.programId,
    tokenProgram: TOKEN_PROGRAM_ID,
    associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
  });

  /**
   * Read one Attribute value directly from the account bytes.
   * Borsh stores a string as [4-byte length][bytes], so we search for "length + key"
   * ("staked" and "staked_at" have different lengths, so they never mix up).
   */
  async function readAttribute(account: anchor.web3.PublicKey, key: string): Promise<string | null> {
    const info = await provider.connection.getAccountInfo(account);
    if (!info) return null;
    const keyBytes = Buffer.from(key);
    const lenBytes = Buffer.alloc(4);
    lenBytes.writeUInt32LE(keyBytes.length);
    const needle = Buffer.concat([lenBytes, keyBytes]);
    const i = info.data.indexOf(needle);
    if (i < 0) return null;
    const valueStart = i + needle.length;
    const valueLen = info.data.readUInt32LE(valueStart);
    return info.data.subarray(valueStart + 4, valueStart + 4 + valueLen).toString();
  }

  async function rewardsBalance(): Promise<number> {
    return (await provider.connection.getTokenAccountBalance(userRewardsAta)).value.uiAmount ?? 0;
  }

  // 1 day of rewards in UI units (mint has 6 decimals)
  const ONE_DAY_UI = POINTS_PER_STAKED_NFT_PER_DAY / 1_000_000;

  it("Create a collection", async () => {
    const collectionName = "Test Collection";
    const collectionUri = "https://example.com/collection";
    const tx = await program.methods.createCollection(collectionName, collectionUri)
    .accountsPartial({
      payer: provider.wallet.publicKey,
      collection: collectionKeypair.publicKey,
      updateAuthority,
      systemProgram: SystemProgram.programId,
      mplCoreProgram: MPL_CORE_PROGRAM_ID,
    })
    .signers([collectionKeypair])
    .rpc();
    console.log("\nYour transaction signature", tx);
    console.log("Collection address", collectionKeypair.publicKey.toBase58());
  });

  it("Mint an NFT", async () => {
    const nftName = "Test NFT";
    const nftUri = "https://example.com/nft";
    const tx = await program.methods.mintNft(nftName, nftUri)
    .accountsPartial({
      user: provider.wallet.publicKey,
      nft: nftKeypair.publicKey,
      collection: collectionKeypair.publicKey,
      updateAuthority,
      systemProgram: SystemProgram.programId,
      mplCoreProgram: MPL_CORE_PROGRAM_ID,
    })
    .signers([nftKeypair])
    .rpc();
    console.log("\nYour transaction signature", tx);
    console.log("NFT address", nftKeypair.publicKey.toBase58());
  });

  it("Initialize stake config", async () => {
    const tx = await program.methods.initializeConfig(POINTS_PER_STAKED_NFT_PER_DAY, FREEZE_PERIOD_IN_DAYS)
    .accountsPartial({
      admin: provider.wallet.publicKey,
      collection: collectionKeypair.publicKey,
      updateAuthority,
      config,
      rewardsMint,
      systemProgram: SystemProgram.programId,
      tokenProgram: TOKEN_PROGRAM_ID,
    })
    .rpc();
    console.log("\nYour transaction signature", tx);
    console.log("Config address", config.toBase58());
    console.log("Points per staked NFT per day", POINTS_PER_STAKED_NFT_PER_DAY);
    console.log("Freeze period in days", FREEZE_PERIOD_IN_DAYS);
    console.log("Rewards mint address", rewardsMint.toBase58());
  });

  it("Stake an NFT", async () => {
    const tx = await program.methods.stake()
    .accountsPartial({
      user: provider.wallet.publicKey,
      updateAuthority,
      config,
      nft: nftKeypair.publicKey,
      collection: collectionKeypair.publicKey,
      systemProgram: SystemProgram.programId,
      mplCoreProgram: MPL_CORE_PROGRAM_ID,
    })
    .rpc();
    console.log("\nYour transaction signature", tx);
  });

  it("Collection shows total_staked = 1", async () => {
    const totalStaked = await readAttribute(collectionKeypair.publicKey, "total_staked");
    console.log("\ntotal_staked", totalStaked);
    assert.equal(totalStaked, "1");
  });

  /**
   * Helper function to advance time with surfnet_timeTravel RPC method
   * @param params - Time travel params (absoluteEpoch, absoluteSlot, or absoluteTimestamp)
   */
  async function advanceTime(params: { absoluteEpoch?: number; absoluteSlot?: number; absoluteTimestamp?: number }): Promise<void> {
    const rpcResponse = await fetch(provider.connection.rpcEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "surfnet_timeTravel",
        params: [params],
      }),
    });

    const result = await rpcResponse.json() as { error?: any; result?: any };
    if (result.error) {
      throw new Error(`Time travel failed: ${JSON.stringify(result.error)}`);
    }
    
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }

  it("Time travel 8 days", async () => {
    await advanceTime({ absoluteTimestamp: Date.now() + TIME_TRAVEL_IN_DAYS * MILLISECONDS_PER_DAY });
    console.log("\nTime traveled in days", TIME_TRAVEL_IN_DAYS);
  });

  it("Claim rewards without unstaking", async () => {
    const tx = await program.methods.claimRewards()
    .accountsPartial(rewardAccounts())
    .rpc();
    console.log("\nYour transaction signature", tx);
    const balance = await rewardsBalance();
    console.log("User rewards balance", balance);
    assert.equal(balance, TIME_TRAVEL_IN_DAYS * ONE_DAY_UI);
    // The NFT is still staked (and still frozen)
    assert.equal(await readAttribute(nftKeypair.publicKey, "staked"), "true");
    assert.equal(await readAttribute(collectionKeypair.publicKey, "total_staked"), "1");
  });

  it("Time travel 8 more days (16 days in total)", async () => {
    await advanceTime({ absoluteTimestamp: Date.now() + 2 * TIME_TRAVEL_IN_DAYS * MILLISECONDS_PER_DAY });
    console.log("\nTime traveled in days", 2 * TIME_TRAVEL_IN_DAYS);
  });

  it("Unstake an NFT", async () => {
    const tx = await program.methods.unstake()
    .accountsPartial(rewardAccounts())
    .rpc();
    console.log("\nYour transaction signature", tx);
    const balance = await rewardsBalance();
    console.log("User rewards balance", balance);
    // claimed 8 days before + 8 new days now
    assert.equal(balance, 2 * TIME_TRAVEL_IN_DAYS * ONE_DAY_UI);
    assert.equal(await readAttribute(collectionKeypair.publicKey, "total_staked"), "0");
  });

  it("Stake the NFT again", async () => {
    const tx = await program.methods.stake()
    .accountsPartial({
      user: provider.wallet.publicKey,
      updateAuthority,
      config,
      nft: nftKeypair.publicKey,
      collection: collectionKeypair.publicKey,
      systemProgram: SystemProgram.programId,
      mplCoreProgram: MPL_CORE_PROGRAM_ID,
    })
    .rpc();
    console.log("\nYour transaction signature", tx);
    assert.equal(await readAttribute(collectionKeypair.publicKey, "total_staked"), "1");
  });

  it("Burn the staked NFT for the bonus", async () => {
    const before = await rewardsBalance();
    const tx = await program.methods.burnStakedNft()
    .accountsPartial(rewardAccounts())
    .rpc();
    console.log("\nYour transaction signature", tx);
    const after = await rewardsBalance();
    console.log("User rewards balance", after);
    // staked again just now -> 0 days, so only the bonus is paid
    assert.equal(after - before, BURN_BONUS_DAYS * ONE_DAY_UI);
    assert.equal(await readAttribute(collectionKeypair.publicKey, "total_staked"), "0");
    // A burned Core asset is left with at most 1 byte of data
    const nftInfo = await provider.connection.getAccountInfo(nftKeypair.publicKey);
    console.log("NFT data length after burn", nftInfo ? nftInfo.data.length : 0);
    assert.isTrue(!nftInfo || nftInfo.data.length <= 1);
  });

});
