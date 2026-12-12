const test = require("node:test");
const assert = require("node:assert/strict");
const {Writable} = require("node:stream");
const {once} = require("node:events");
const {streamFile} = require("./file-response.cjs");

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
