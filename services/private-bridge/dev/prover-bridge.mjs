// For `wrangler dev` only. The local Workers runtime uses HTTP/1.1, and the Miden prover refuses it with 464. This
// server takes HTTP/1.1 on a loopback port and sends HTTP/2 to the prover. Cloudflare itself uses HTTP/2.
// It logs only the HTTP status, because a request contains the private note.
import fs from 'node:fs';
import http from 'node:http';
import http2 from 'node:http2';

const PORT = 8798;
const artifact = JSON.parse(fs.readFileSync(new URL('../contracts/passthrough.testnet.json', import.meta.url), 'utf8'));

const server = http.createServer((request, response) => {
  const chunks = [];
  request.on('data', chunk => chunks.push(chunk));
  request.on('end', () => {
    const session = http2.connect(artifact.proverUrl);
    const fail = () => {
      session.destroy();
      if (!response.headersSent) response.statusCode = 502;
      response.end();
    };
    session.on('error', fail);
    const upstream = session.request({
      ':method': 'POST',
      ':path': request.url,
      'content-type': request.headers['content-type'],
      accept: 'application/grpc-web+proto',
      'x-grpc-web': '1',
      te: 'trailers'
    });
    upstream.on('error', fail);
    upstream.on('response', headers => {
      response.statusCode = headers[':status'];
      for (const [name, value] of Object.entries(headers)) if (!name.startsWith(':')) response.setHeader(name, value);
      console.log(`prover answer ${headers[':status']}`);
    });
    upstream.on('data', chunk => response.write(chunk));
    upstream.on('end', () => {
      response.end();
      session.close();
    });
    upstream.end(Buffer.concat(chunks));
  });
});
server.listen(PORT, '127.0.0.1', () => console.log(`Prover bridge on http://127.0.0.1:${PORT}`));
