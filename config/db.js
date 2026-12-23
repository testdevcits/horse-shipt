const mongoose = require("mongoose");

let isConnected = false; // to prevent multiple connections in serverless

const ensureQuoteIndexes = async (connection) => {
  const collection = connection.db.collection("shipmentquotes");
  const activeQuoteIndexName = "shipment_1_shipper_1_active";

  try {
    const indexes = await collection.indexes();
    const oldQuoteIndex = indexes.find(
      (index) =>
        index.key?.shipment === 1 &&
        index.key?.shipper === 1 &&
        !index.partialFilterExpression
    );

    if (oldQuoteIndex) {
      await collection.dropIndex(oldQuoteIndex.name);
    }

    await collection.createIndex(
      { shipment: 1, shipper: 1 },
      {
        name: activeQuoteIndexName,
        unique: true,
        partialFilterExpression: { isActive: true },
      }
    );
    await collection.createIndex(
      { paymentStatus: 1, tripStatus: 1, payoutStatus: 1, paymentReleasedAt: -1, updatedAt: -1 },
      { name: "transfer_ledger_completed_recent" }
    );
    await collection.createIndex(
      { paymentStatus: 1, tripStatus: 1, payoutStatus: 1, updatedAt: -1 },
      { name: "transfer_ledger_pending_recent" }
    );
    await connection.db.collection("subscriptions").createIndex(
      { status: 1, amount: 1 },
      { name: "subscription_active_ledger_amount" }
    );
    await connection.db.collection("shippervehicles").createIndex(
      { shipper: 1, createdAt: -1 },
      { name: "shipper_vehicles_recent" }
    );
    await connection.db.collection("drivers").createIndex(
      { shipper: 1, createdAt: -1 },
      { name: "shipper_drivers_recent" }
    );
    await connection.db.collection("usernotifications").createIndex(
      { role: 1, user: 1, createdAt: -1 },
      { name: "role_1_user_1_createdAt_-1" }
    );
    await connection.db.collection("usernotifications").createIndex(
      { role: 1, user: 1, read: 1, createdAt: -1 },
      { name: "role_1_user_1_read_1_createdAt_-1" }
    );
  } catch (error) {
    if (error.codeName !== "NamespaceNotFound") {
      
    }
  }
};

const connectDB = async () => {
  if (isConnected) {
    return;
  }

  try {
    const conn = await mongoose.connect(process.env.MONGO_URI, {
      useNewUrlParser: true,
      useUnifiedTopology: true,
    });

    isConnected = true;
    await ensureQuoteIndexes(conn.connection);
  } catch (error) {
    
    process.exit(1); // Exit process with failure
  }
};

module.exports = connectDB;
