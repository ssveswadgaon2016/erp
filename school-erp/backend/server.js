require('dotenv').config();
const { validateEnv } = require('./src/config/env');
validateEnv();

const app = require('./src/app');
const connectDatabase = require('./config/db');
const { seedDemoUsers } = require('./src/services/seedDemoUsers.service');
const { bootstrapProductionAdmin } = require('./src/services/bootstrapAdmin.service');
const { closePdfBrowser } = require('./src/services/documentService');


const PORT = process.env.PORT || 5000;

const startServer = async () => {
  try {
    // Ensure database is connected before starting the HTTP server.
    await connectDatabase();

    if (process.env.NODE_ENV !== 'production') {
      const seededUsers = await seedDemoUsers();
      const createdCount = seededUsers.filter((user) => user.created).length;
      if (createdCount > 0) {
        console.log(`Seeded ${createdCount} demo user${createdCount === 1 ? '' : 's'}`);
      }
    } else {
      await bootstrapProductionAdmin();
    }

    const server = app.listen(PORT, '0.0.0.0', () => {
      console.log(`Server is running on port ${PORT}`);
    });

    const shutdown = async () => {
      await closePdfBrowser();
      server.close(() => process.exit(0));
    };

    process.once('SIGTERM', shutdown);
    process.once('SIGINT', shutdown);
  } catch (error) {
    console.error('Server startup failed:', error.message);
    process.exit(1);
  }
};

startServer();
