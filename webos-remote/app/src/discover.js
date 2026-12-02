import dgram from 'node:dgram';

const ST = 'urn:lge-com:service:webos-second-screen:1';

/** Find LG webOS TVs on the LAN via SSDP. Resolves to a list of IPs (needs host networking). */
export function discover({ timeoutMs = 4000 } = {}) {
  return new Promise((resolve) => {
    const found = new Set();
    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    const msg = Buffer.from(
      ['M-SEARCH * HTTP/1.1', 'HOST: 239.255.255.250:1900', 'MAN: "ssdp:discover"', 'MX: 2', `ST: ${ST}`, '', ''].join('\r\n'),
    );
    socket.on('message', (data, rinfo) => {
      if (data.toString().toLowerCase().includes('webos')) found.add(rinfo.address);
    });
    socket.on('error', () => {
      socket.close();
      resolve([...found]);
    });
    socket.bind(0, () => {
      socket.setBroadcast(true);
      socket.send(msg, 1900, '239.255.255.250');
      setTimeout(() => socket.send(msg, 1900, '239.255.255.250'), 500);
    });
    setTimeout(() => {
      try {
        socket.close();
      } catch {
        /* already closed */
      }
      resolve([...found]);
    }, timeoutMs);
  });
}
