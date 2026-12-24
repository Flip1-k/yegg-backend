let io = null;

function initSocket(server) {
  const { Server } = require('socket.io');
  io = new Server(server, {
    cors: { origin: '*' },
  });

  io.on('connection', (socket) => {
    socket.on('join_order', (orderNumber) => {
      if (typeof orderNumber === 'string' && orderNumber.startsWith('YEG-')) {
        socket.join(`order:${orderNumber}`);
      }
    });

    socket.on('join_admin', () => {
      socket.join('admin_room');
    });
  });

  return io;
}

function getIO() {
  return io;
}

module.exports = { initSocket, getIO };