import { assertSingletonVersionsSatisfied } from '../shareScope.js';

describe('assertSingletonVersionsSatisfied', () => {
  it('passes when the loaded singleton satisfies every required version', () => {
    expect(() =>
      assertSingletonVersionsSatisfied(
        {
          react: {
            '18.3.1': {
              version: '18.3.1',
              singleton: true,
              loaded: true,
              requiredVersion: '^18.2.0',
            },
          },
        },
        'MiniApp'
      )
    ).not.toThrow();
  });

  it('throws when a remote requires a singleton version the shell cannot provide', () => {
    expect(() =>
      assertSingletonVersionsSatisfied(
        {
          react: {
            '18.3.1': {
              version: '18.3.1',
              singleton: true,
              loaded: true,
              requiredVersion: '^18.2.0',
            },
            '19.0.0': {
              version: '19.0.0',
              singleton: true,
              requiredVersion: '^19.0.0',
              from: 'MiniApp',
            },
          },
        },
        'MiniApp'
      )
    ).toThrow(
      /Shared singleton "react" version 18\.3\.1 does not satisfy required version \^19\.0\.0 requested by "MiniApp"/
    );
  });

  it('ignores non-singleton packages and wildcard ranges', () => {
    expect(() =>
      assertSingletonVersionsSatisfied(
        {
          'some-lib': {
            '1.0.0': {
              version: '1.0.0',
              loaded: true,
              requiredVersion: '^2.0.0',
            },
          },
          react: {
            '18.3.1': {
              version: '18.3.1',
              singleton: true,
              loaded: true,
              requiredVersion: '*',
            },
          },
        },
        'MiniApp'
      )
    ).not.toThrow();
  });

  it('does not throw for entries without a loaded version yet', () => {
    expect(() =>
      assertSingletonVersionsSatisfied(
        {
          react: {
            '19.0.0': {
              version: '19.0.0',
              singleton: true,
              requiredVersion: '^19.0.0',
              from: 'MiniApp',
            },
          },
        },
        'MiniApp'
      )
    ).not.toThrow();
  });
});
