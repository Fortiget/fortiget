const classifier = () => require('../lambda/file-classifier/index.js');
const catalogApi = () => require('../lambda/catalog-api/index.js');

describe('Lambda handlers', () => {
  test('classifier rejects invocation while classification is unimplemented', async () => {
    await expect(classifier().handler()).rejects.toThrow(
      'File classification handler is not implemented.',
    );
  });

  test('catalog API returns its unimplemented response', async () => {
    await expect(catalogApi().handler()).resolves.toEqual({
      statusCode: 501,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ error: 'not_implemented' }),
    });
  });
});
