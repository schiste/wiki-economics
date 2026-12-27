const test = require("node:test");
const assert = require("node:assert/strict");
const {Writable} = require("node:stream");
const {once} = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const {gunzipSync} = require("node:zlib");
const {createCompressedFiles, sendFile, streamFile} = require("./file-response.cjs");

test("client disconnect closes the upstream file stream", async () => {
  const sink = new Writable({write(_chunk, _encoding, done) { this.destroy(); done(); }});
  const closed = new Promise(resolve => sink.once("pipe", source => {
    resolve(once(source, "close").catch(error => {
      assert.equal(error.code, "ERR_STREAM_PREMATURE_CLOSE");
    }).then(() => source));
  }));
  streamFile(require.resolve("./machine-api.cjs"), sink);
  const source = await closed;
  assert.ok(source.destroyed);
});

function answer() {
  const chunks = [];
  const response = new Writable({write(chunk, _encoding, done) { chunks.push(chunk); done(); }});
  response.writeHead = (status, headers) => Object.assign(response, {status, headers});
  return {response, body: () => Buffer.concat(chunks)};
}
const request = (encoding, method = "GET") => ({method, headers: {"accept-encoding": encoding}});
const quiet = {error() {}};

test("text files are compressed only for browsers that accept it", async () => {
  const headers = {"Content-Type": "text/javascript; charset=utf-8", ETag: 'W/"a"'};
  const original = fs.readFileSync(__filename);
  for (const [encoding, zipped] of [["gzip, br", true], ["gzip;q=0", false], [undefined, false]]) {
    const {response, body} = answer();
    const sent = once(response, "finish");
    await sendFile(request(encoding), response, __filename, headers);
    await sent;
    assert.equal(response.headers["Content-Encoding"], zipped ? "gzip" : undefined);
    assert.equal(response.headers["Content-Length"], body().length);
    assert.deepEqual(zipped ? gunzipSync(body()) : body(), original);
  }
  const {response, body} = answer();
  await sendFile(request("gzip", "HEAD"), response, __filename, headers);
  assert.equal(body().length, 0);
  assert.ok(response.headers["Content-Length"] > 0);
});

test("data files are sent as they are, with their size", async () => {
  const {response, body} = answer();
  await sendFile(request("gzip"), response, __filename, {"Content-Type": "application/octet-stream"});
  await once(response, "finish");
  assert.equal(response.headers["Content-Encoding"], undefined);
  assert.equal(response.headers["Content-Length"], body().length);
});

test("a file that disappears gives an error page, not a crash", async () => {
  const {response} = answer();
  const file = path.join(__dirname, "admin-server.cjs");
  const read = fs.promises.readFile;
  fs.promises.readFile = async () => { throw Object.assign(new Error("gone"), {code: "ENOENT"}); };
  try {
    await sendFile(request("gzip"), response, file, {"Content-Type": "text/html", ETag: "gone"}, quiet);
  } finally {
    fs.promises.readFile = read;
  }
  assert.equal(response.status, 500);
});

test("the compressed copies stay within their limit", async () => {
  const first = await createCompressedFiles(1)(__filename, "one");
  const size = first.length;
  const files = createCompressedFiles(size);
  const kept = await files(__filename, "one");
  assert.equal(await files(__filename, "one"), kept);
  await files(__filename, "two");
  assert.notEqual(await files(__filename, "one"), kept);
});

test("requests for one file at the same time compress it once", async () => {
  const files = createCompressedFiles();
  const [first, second] = await Promise.all([files(__filename, "one"), files(__filename, "one")]);
  assert.equal(first, second);
});

test("a file that cannot be read does not stop the next one", async () => {
  const files = createCompressedFiles();
  const missing = files(path.join(__dirname, "no-such-file"), "missing");
  const next = files(__filename, "next");
  await assert.rejects(missing, {code: "ENOENT"});
  assert.ok((await next).length > 0);
});
