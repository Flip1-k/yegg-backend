const http = require('http');
const app = require('./app');
const { initSocket } = require('./socket');
const { startTimeoutWorker } = require('./services/timeoutWorker');

const PORT = process.env.PORT || 3000;
const server = http.createServer(app);

initSocket(server);
startTimeoutWorker();

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Yegg running on port ${PORT}`);
});