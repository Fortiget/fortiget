import { createItemsHandler, type Item, type ItemStore } from '../src/api/handler';

class MemoryItemStore implements ItemStore {
  readonly items: Item[] = [];

  async list(): Promise<Item[]> {
    return this.items;
  }

  async create(item: Item): Promise<void> {
    this.items.push(item);
  }

  async delete(id: string): Promise<void> {
    const index = this.items.findIndex((item) => item.id === id);
    if (index !== -1) this.items.splice(index, 1);
  }
}

function request(
  method: string,
  rawPath: string,
  body?: string,
  id?: string,
) {
  return {
    requestContext: { http: { method } },
    rawPath,
    body: body ?? null,
    pathParameters: id ? { id } : null,
  };
}

describe('items API handler', () => {
  test('returns items from the store', async () => {
    const store = new MemoryItemStore();
    store.items.push({ id: 'one', text: 'First item', createdAt: '2026-01-01T00:00:00.000Z' });
    const handler = createItemsHandler(store);

    const response = await handler(request('GET', '/api/items'));

    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body ?? '')).toEqual(store.items);
  });

  test('creates an item with trimmed text', async () => {
    const store = new MemoryItemStore();
    const handler = createItemsHandler(store);

    const response = await handler(request('POST', '/api/items', JSON.stringify({ text: '  Hello  ' })));
    const body = JSON.parse(response.body ?? '') as Item;

    expect(response.statusCode).toBe(201);
    expect(body.text).toBe('Hello');
    expect(store.items).toContainEqual(body);
  });

  test('rejects empty item text', async () => {
    const store = new MemoryItemStore();
    const handler = createItemsHandler(store);

    const response = await handler(request('POST', '/api/items', JSON.stringify({ text: '   ' })));

    expect(response.statusCode).toBe(400);
    expect(store.items).toHaveLength(0);
  });

  test('deletes an item by id', async () => {
    const store = new MemoryItemStore();
    store.items.push({ id: 'one', text: 'First item', createdAt: '2026-01-01T00:00:00.000Z' });
    const handler = createItemsHandler(store);

    const response = await handler(request('DELETE', '/api/items/one', undefined, 'one'));

    expect(response.statusCode).toBe(204);
    expect(store.items).toHaveLength(0);
  });
});
