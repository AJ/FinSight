/** Positioned PDF.js environment boundary; production extraction/layout/parsers stay real. */
export const pdfjsFixture = {
  text: '',
  waitForText: undefined as undefined | (() => Promise<void>),
  open() {
    const text = pdfjsFixture.text;
    return { onPassword: null,
      promise: Promise.resolve({ numPages: 1, getPage: async () => ({ getTextContent: async () => {
        await pdfjsFixture.waitForText?.();
        return { items: text.split('\n').filter(Boolean).map((str, index) => ({ str, width: str.length * 5, height: 10,
          transform: [1, 0, 0, 10, 40, 800 - index * 15] })) };
      } }) }), destroy: async () => undefined };
  },
};
