let io = null;

function initSocket(server) {
  const { Server } = require('socket.io');
  io = new Server(server, {
    cors: { origin: '*' }, // Tighten in production if needed
  });

  io.on('connection', (socket) => {
    socket.on('join_order', (orderNumber) => {
      if (typeof orderNumber === 'string' && orderNumber.startsWith('YEG-')) {
        socket.join(`order:${orderNumber}`);
      }
    });
  });

  return io;
}

function getIO() {
  return io;
}

module.exports = { initSocket, getIO };