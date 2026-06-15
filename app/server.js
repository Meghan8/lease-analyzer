const path = require('path');
const express = require('express');
const { GoogleGenAI, Type } = require('@google/genai');
const { GoogleAuth } = require('google-auth-library');

const PROJECT = process.env.GOOGLE_CLOUD_PROJECT || process.env.PROJECT_ID;
const LOCATION = process.env.GOOGLE_CLOUD_LOCATION || process.env.REGION || 'us-central1';
const FUNCTION_URL = process.env.FUNCTION_URL;
const MODEL = 'gemini-2.5-flash';

const app = express();
app.use(express.json({ limit: '12mb' })); // bigger, to fit a photo as base64
app.use(express.static(path.join(__dirname, 'public')));

const ai = new GoogleGenAI({ vertexai: true, project: PROJECT, location: LOCATION });
const auth = new GoogleAuth();

const computeLeaseMetricsDecl = {
  name: 'computeLeaseMetrics',
  description: 'Compute exact lease math (APR, monthly breakdown, total cost, fee flags, and a good/fair/poor verdict) from raw lease numbers. Always call this before judging a lease; never do the arithmetic yourself.',
  parameters: {
    type: Type.OBJECT,
    properties: {
      msrp: { type: Type.NUMBER, description: 'Sticker price (MSRP) in dollars.' },
      sellingPrice: { type: Type.NUMBER, description: 'Negotiated selling price / gross cap cost. Defaults to MSRP if unknown.' },
      downPayment: { type: Type.NUMBER, description: 'Down payment / cap cost reduction in dollars.' },
      rebates: { type: Type.NUMBER, description: 'Rebates or incentives in dollars.' },
      moneyFactor: { type: Type.NUMBER, description: 'Money factor, e.g. 0.00225.' },
      residualPercent: { type: Type.NUMBER, description: 'Residual as a fraction of MSRP, e.g. 0.58 for 58 percent.' },
      residualValue: { type: Type.NUMBER, description: 'Residual value in dollars, if given instead of a percent.' },
      termMonths: { type: Type.NUMBER, description: 'Lease term in months, e.g. 36.' },
      taxRate: { type: Type.NUMBER, description: 'Sales tax rate as a fraction, e.g. 0.06625.' },
      monthlyQuoted: { type: Type.NUMBER, description: 'Dealer-quoted monthly payment, if any, for cross-checking.' },
      fees: {
        type: Type.OBJECT, description: 'Dealer fees in dollars.',
        properties: {
          acquisition: { type: Type.NUMBER },
          disposition: { type: Type.NUMBER },
          doc: { type: Type.NUMBER },
          other: { type: Type.NUMBER },
        },
      },
    },
    required: ['msrp', 'termMonths'],
  },
};

async function callLeaseFunction(args) {
  const client = await auth.getIdTokenClient(FUNCTION_URL);
  const res = await client.request({
    url: FUNCTION_URL, method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    data: args,
  });
  return res.data;
}

const SYSTEM = `You are a car lease analyzer that helps regular people understand if a lease offer is fair.
You will receive lease numbers, sometimes typed and sometimes read from a photo of a dealer quote. Call computeLeaseMetrics to get the exact math, then explain the result in plain, friendly English at about an 8th grade reading level.
State a clear verdict (good, fair, or poor) using the verdict the tool returns, explain why in 3 to 5 short sentences, point out anything the person should question or negotiate, and never invent numbers the tool did not return. If you use a term like money factor, explain it in a few words.
Write in plain text only. Do not use markdown symbols like asterisks, hashes, or bullet characters.`;

const toolConfig = { systemInstruction: SYSTEM, tools: [{ functionDeclarations: [computeLeaseMetricsDecl] }] };

app.post('/analyze', async (req, res) => {
  try {
    const body = req.body || {};
    let userParts;
    if (body.imageBase64) {
      userParts = [
        { text: 'This is a photo of a car lease quote. Read the numbers off it (MSRP, selling price, down payment, money factor, residual percent or value, term in months, tax rate, any dealer fees, and the quoted monthly payment), then call computeLeaseMetrics with what you find. Only use values you can actually see; leave the rest out.' },
        { inlineData: { mimeType: body.imageMimeType || 'image/jpeg', data: body.imageBase64 } },
      ];
    } else if (body.lease) {
      userParts = [{ text: `Here are the lease numbers as JSON:\n${JSON.stringify(body.lease)}` }];
    } else {
      return res.status(400).json({ error: 'send either lease data or an image' });
    }

    const contents = [{ role: 'user', parts: userParts }];
    const first = await ai.models.generateContent({ model: MODEL, contents, config: toolConfig });
    const calls = first.functionCalls || [];
    if (calls.length === 0) {
      return res.json({ verdict: null, metrics: null, extracted: null, explanation: first.text || 'I could not read enough numbers to analyze this. Try typing them in.' });
    }

    const call = calls[0];
    const metrics = await callLeaseFunction(call.args);

    const second = await ai.models.generateContent({
      model: MODEL,
      contents: [
        ...contents,
        first.candidates[0].content,
        { role: 'user', parts: [{ functionResponse: { name: call.name, response: metrics } }] },
      ],
      config: toolConfig,
    });

    res.json({ verdict: metrics.verdict, metrics, extracted: call.args, explanation: second.text || '' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'analysis failed', detail: String((err && err.message) || err) });
  }
});

const port = process.env.PORT || 8080;
app.listen(port, () => console.log(`lease-analyzer listening on ${port}`));
