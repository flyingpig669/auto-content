import { test } from 'node:test';
import assert from 'node:assert/strict';
import { balanceProvider, deepseekBalance } from '../dist/trends/deepseek-balance.js';

const config = { provider: 'auto', llmApiKey: 'example-key', llmBaseUrl: 'https://api.deepseek.com/v1', llmModel: 'deepseek-chat' };

test('DeepSeek 官方接口按原币种显示余额和可用状态', async () => {
  const result = await deepseekBalance(config, async (url, options) => {
    assert.equal(url, 'https://api.deepseek.com/user/balance');
    assert.equal(options.headers.Authorization, 'Bearer example-key');
    assert.equal(options.redirect, 'error');
    return Response.json({ is_available: false, balance_infos: [{ currency: 'CNY', total_balance: '0.00', granted_balance: '0' }] });
  });
  assert.deepEqual(result, { is_available: false, balance_infos: [{ currency: 'CNY', total_balance: '0.00' }] });
});

test('网关密钥和免费翻译不调用官方余额接口，失效凭据有明确提示', async () => {
  const gateway = { ...config, llmBaseUrl: 'https://api.deepseek.com.example.org/v1' };
  assert.equal(balanceProvider(gateway), 'gateway');
  assert.equal(await deepseekBalance(gateway, () => assert.fail('Unexpected network request')), null);
  assert.equal(balanceProvider({ ...config, provider: 'google' }), null);
  assert.equal(balanceProvider({ ...config, llmApiKey: undefined }), null);
  await assert.rejects(deepseekBalance(config, async () => new Response('', { status: 401 })), /请检查 DeepSeek API Key/);
});
