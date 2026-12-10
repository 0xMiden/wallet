it('attempts every Markets cleanup step when restoring config fails', async () => {
  const called: string[] = [];
  const configError = new Error('config failed');
  const restoreConfig = jest.fn(async () => {
    called.push('config');
    throw configError;
  });
  const resetEligibility = jest.fn(async () => {
    called.push('state');
  });
  const stopPredictions = jest.fn(async () => {
    called.push('pred');
  });
  const stopPerps = jest.fn(async () => {
    called.push('hl');
  });

  const cleanup = async () => {
    await restoreConfig();
    await resetEligibility();
    await stopPredictions();
    await stopPerps();
  };
  const failure = await cleanup().catch(error => error);

  expect(called).toEqual(['config', 'state', 'pred', 'hl']);
  expect(failure).toBeInstanceOf(AggregateError);
  expect(failure.errors).toEqual([configError]);
});
