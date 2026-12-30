// Standalone Node.js OBD-II BLE reader for MODAXE OBDII / ELM327 BLE adapters.
// Usage: npm install @abandonware/noble && node scripts/obd-node.mjs
import noble from '@abandonware/noble';

const UART_SERVICES = ['ffe0', 'fff0', '18f0', '6e400001b5a3f393e0a9e50e24dcca9e'];

noble.on('stateChange', (state) => {
  if (state === 'poweredOn') {
    console.log('Scanning for MODAXE OBDII...');
    noble.startScanning([], false);
  }
});

noble.on('discover', async (peripheral) => {
  const name = peripheral.advertisement.localName || '';
  if (!/modaxe|obd|elm/i.test(name)) return;

  noble.stopScanning();
  console.log('Found:', name);

  await peripheral.connectAsync();
  const { characteristics } = await peripheral.discoverAllServicesAndCharacteristicsAsync();

  const uartChars = characteristics.filter((c) =>
    UART_SERVICES.some((u) => (c._serviceUuid || '').toLowerCase().includes(u)),
  );
  const pool = uartChars.length ? uartChars : characteristics;

  const writeChar = pool.find((c) => c.properties.includes('write') || c.properties.includes('writeWithoutResponse'));
  const notifyChar = pool.find((c) => c.properties.includes('notify') || c.properties.includes('indicate'));

  if (!writeChar || !notifyChar) {
    console.error('No write/notify characteristics found:', characteristics.map((c) => c.uuid));
    process.exit(1);
  }

  let buf = '';
  let waiter = null;

  notifyChar.on('data', (chunk) => {
    buf += chunk.toString('ascii');
    if (waiter && buf.includes('>')) {
      const out = buf;
      buf = '';
      const res = waiter;
      waiter = null;
      res(out);
    }
  });
  await notifyChar.subscribeAsync();

  const send = (cmd, timeoutMs = 800) =>
    new Promise((resolve) => {
      buf = '';
      const t = setTimeout(() => {
        const out = buf;
        buf = '';
        waiter = null;
        resolve(out);
      }, timeoutMs);
      waiter = (out) => {
        clearTimeout(t);
        resolve(out);
      };
      const noResp = writeChar.properties.includes('writeWithoutResponse');
      writeChar.write(Buffer.from(cmd + '\r', 'ascii'), noResp);
    });

  console.log('ATZ:', await send('ATZ', 1200));
  await send('ATE0');
  await send('ATL0');
  await send('ATSP0');
  console.log('0100:', await send('0100', 1200));

  setInterval(async () => {
    const rpmRaw = await send('01 0C');
    const spdRaw = await send('01 0D');
    const coolRaw = await send('01 05');
    const voltRaw = await send('AT RV');
    const fuelRaw = await send('01 51');
    console.log({ rpmRaw, spdRaw, coolRaw, voltRaw, fuelRaw });
  }, 1500);
});
