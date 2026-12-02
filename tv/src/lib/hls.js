import '../../../src/vendor/hls.light.min.js';

export function getHls() {
  return (typeof window !== 'undefined' && window.Hls) || (typeof self !== 'undefined' && self.Hls) || null;
}
