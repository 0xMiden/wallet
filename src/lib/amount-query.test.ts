import { amountFromQuery } from './amount-query';

describe('amountFromQuery', () => {
  it.each([
    ['?amount=10', '10'],
    ['?to=abc&amount=0.5', '0.5'],
    ['?amount=-1', ''],
    ['?amount=+10', ''],
    ['?amount=10+', ''],
    ['?amount=%E0%A4%A', ''],
    ['?%E0%A4%A=1&amount=5', '5'],
    ['?amount=1e9', ''],
    ['?amount=1.2.3', ''],
    ['?amount=', ''],
    ['', ''],
    [undefined, '']
  ])('reads %s as "%s"', (search, amount) => {
    expect(amountFromQuery(search)).toBe(amount);
  });
});
