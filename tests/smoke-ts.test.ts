interface User {
  name: string;
  age: number;
}

describe('TypeScript Smoke Test', () => {
  it('should handle typed objects', () => {
    const user: User = { name: 'Arman', age: 30 };
    expect(user.name).toBe('Arman');
    expect(user.age).toBeGreaterThan(18);
  });
});
