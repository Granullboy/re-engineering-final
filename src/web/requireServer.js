'use strict';

const servers = require('../services/servers');
const httpError = require('../utils/httpError');

/** Load a server row or throw a JSON-friendly 404. */
function requireServer(id) {
  const server = servers.getServer(id);
  if (!server) throw httpError(404, 'Server not found');
  return server;
}

module.exports = requireServer;
