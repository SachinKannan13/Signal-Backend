// signal_backend/api/index.js
//
// Vercel entry point. vercel.json routes every path through this file, which
// just re-exports the Express app assembled in ../index.js (index.js guards
// its own app.listen() call so requiring it here never binds a port).
'use strict';

const { app } = require('../index');

module.exports = app;
