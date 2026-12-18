const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

function setup({ enabled = true } = {}) {
  const sent = [];
  const lookup = () => {
    const user = { email: 'recipient@example.com' };
    return { ...user, select: () => ({ lean: async () => user }) };
  };
  const template = require('../utils/mailTemplates/baseTemplate');
  const urls = { buildFrontendUrl: p => `https://example.com${p}`,
    getFrontendUrl: () => 'https://example.com' };
  const mocks = {
    './chatDiagnostics': { chatLog: () => {} },
    nodemailer: { createTransport: () => ({ sendMail: async mail => sent.push(mail) }) },
    twilio: () => { throw new Error('SMS should be disabled'); },
    '../models/customer/customerModel': { findById: lookup },
    '../models/shipper/shipperModel': { findById: lookup },
    '../models/customer/CustomerShipment': { findById: () => ({
      select: () => ({ lean: async () => ({ shipmentCode: 'HS-123' }) }),
    }) },
    './customerNotifications': { sendCustomerNotification: async () => {} },
    './shipperSmsSend': { sendShipperSms: async () => {} },
    './notificationPreferences': {
      isCustomerNotificationEnabled: async () => enabled,
      getShipperChannelSettings: async () => ({ email: enabled, sms: false }),
    },
    './mailTemplates/baseTemplate': template,
    './frontendUrl': urls,
  };
  function load(file) {
    const module = { exports: {} };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../utils', file), 'utf8'), {
      require: name => {
        if (!(name in mocks)) throw new Error(`Unexpected dependency: ${name}`);
        return mocks[name];
      }, module, exports: module.exports, console,
      process: { env: { EMAIL_HOST: 'smtp.example.com', EMAIL_PORT: '465', EMAIL_USER: 'test@example.com', EMAIL_PASS: 'test' } },
    });
    return module.exports;
  }
  mocks['./shipperMailSend'] = load('shipperMailSend.js');
  return { service: load('chatNotificationService.js'), sent,
    shipperEmail: mocks['./shipperMailSend'].sendShipperEmail };
}

for (const role of ['customer', 'shipper']) {
  test(`${role} chat email includes message, shipment and sign-in action`, async () => {
    const { service, sent } = setup();
    await service.notifyChatReceiver({ receiverRole: role, receiverId: 'user',
      senderRole: role === 'customer' ? 'shipper' : 'customer',
      shipmentId: 'shipment', messageText: '<script>alert(1)</script> Pickup at 9?' });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, 'recipient@example.com');
    assert.ok(sent[0].text.includes('HS-123'));
    assert.ok(sent[0].text.includes('Pickup at 9?'));
    assert.ok(sent[0].text.includes('https://example.com/login'));
    assert.ok(sent[0].html.includes('Sign in to reply'));
    assert.ok(sent[0].html.includes('href="https://example.com/login"'));
    assert.ok(!sent[0].html.includes('<script>'));
  });
  test(`${role} disabled message notifications suppress email`, async () => {
    const { service, sent } = setup({ enabled: false });
    await service.notifyChatReceiver({ receiverRole: role, receiverId: 'user', messageText: 'Hello' });
    assert.equal(sent.length, 0);
  });
}

test('other shipper emails retain the existing button', async () => {
  const { shipperEmail, sent } = setup();
  await shipperEmail('shipper', 'Shipment update', 'Your shipment is ready');
  assert.ok(sent[0].html.includes('Open Horse Shipt'));
  assert.ok(!sent[0].html.includes('Sign in to reply'));
});
