/* Test js/game-weak-words-pull.js: chọn từ sai mới từ /api/game/weak-words, không đẩy lại lần đã xử lý. */
describe('game weak words pull', () => {
  it('lấy tối đa max từ mới nhất (server trả giảm dần), trả theo thứ tự cũ → mới', () => {
    const words = [{ id: 'c' }, { id: 'b' }, { id: 'a' }];
    assert.deepEqual(pickWeakIds(words, 2), ['b', 'c']);
    assert.deepEqual(pickWeakIds(words, 10), ['a', 'b', 'c']);
  });
  it('dữ liệu hỏng/thiếu không làm lỗi', () => {
    assert.deepEqual(pickWeakIds(null, 10), []);
    assert.deepEqual(pickWeakIds([null, { id: 5 }, { id: 'x' }], 10), ['x']);
  });
});
