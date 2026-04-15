import { MidenRpcClient } from './src/chains/miden/provider.js';

async function main() {
  const client = new MidenRpcClient('https://rpc.testnet.miden.io');
  console.log('Connecting to Miden testnet via gRPC...');

  try {
    const status = await client.getStatus();
    console.log('✅ Connected!');
    console.log('   Version:', status.version);
    console.log('   Chain tip:', status.store?.chain_tip);
    console.log('   Block producer:', status.block_producer?.status);

    const blockNum = await client.getBlockNumber();
    console.log('   Current block:', blockNum);

    const header = await client.getBlockHeaderByNumber();
    console.log('   Latest header block_num:', header.blockHeader?.block_num);

    client.close();
  } catch (err: any) {
    console.error('❌ Failed:', err.message);
    client.close();
    process.exit(1);
  }
}

main();
