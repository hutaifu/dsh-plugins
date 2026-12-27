export function compactNow(text) {
  return text.split('\n').filter(line => !/^【账本·(?:最后|上一条)】/.test(line)).join('\n')
}
