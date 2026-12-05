// Wellmus WhatsApp Cloud API webhook
// GET: Meta verification (hub.mode=subscribe, hub.verify_token, hub.challenge)
// POST: accept WhatsApp webhook JSON, log it, return 200. No auto-reply, no sending, no DB.
const VERIFY_TOKEN = process.env.WHATSAPP_VERIFY_TOKEN || 'wellmus_whatsapp_2026';

module.exports = async (req, res) => {
  if (req.method === 'GET') {
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];
    if (mode === 'subscribe' && token === VERIFY_TOKEN) {
      res.status(200).send(challenge || '');
      return;
    }
    res.status(403).send('Forbidden');
    return;
  }

  if (req.method === 'POST') {
    console.log('WhatsApp webhook POST:', JSON.stringify(req.body));
    res.status(200).send('OK');
    return;
  }

  res.status(405).send('Method Not Allowed');
};
