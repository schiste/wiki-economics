"use strict";
const {pipeline} = require("node:stream");
const {createReadStream} = require("node:fs");

function streamFile(file, response, range, logger = console) {
  pipeline(createReadStream(file, range), response, error => {
    if (error && error.code !== "ERR_STREAM_PREMATURE_CLOSE" && error.code !== "ECONNRESET") {
      logger.error?.("File response interrupted", {code: error.code});
    }
  });
}

module.exports = {streamFile};
