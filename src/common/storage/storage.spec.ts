import { isUploadKeyUnder, toUploadKey } from './media-path';
import { assertMediaUpload, buildMediaFileName, decodeBase64Upload, isInlineSafeFilePath } from './upload-policy';

describe('media-path: kiểm tra quyền sở hữu file (S6)', () => {
  const under = (url: string, prefix: string) => isUploadKeyUnder(toUploadKey(url, null), prefix);

  it('nhận file đúng thư mục chủ sở hữu', () => {
    expect(under('/uploads/posts/7/a.png', 'uploads/posts/7/')).toBe(true);
    expect(under('/uploads/messages/abc/f.pdf?v=1', 'uploads/messages/abc/')).toBe(true);
  });

  it('chặn path traversal và thư mục người khác', () => {
    expect(under('/uploads/posts/7/../8/a.png', 'uploads/posts/7/')).toBe(false);
    expect(under('/uploads/posts/7%2F..%2F8/a.png', 'uploads/posts/7/')).toBe(false);
    expect(under('/uploads/posts/70/a.png', 'uploads/posts/7/')).toBe(false);
    expect(under('https://evil.com/x.png', 'uploads/posts/7/')).toBe(false);
  });
});

describe('upload-policy (S8)', () => {
  it('chỉ nhận ảnh/video hợp lệ, từ chối svg/html', () => {
    expect(assertMediaUpload('image/png', 'image')).toEqual({ contentType: 'image/png', ext: 'png' });
    expect(assertMediaUpload('video/mp4', 'image-video').ext).toBe('mp4');
    expect(() => assertMediaUpload('image/svg+xml', 'image')).toThrow();
    expect(() => assertMediaUpload('text/html', 'image-video')).toThrow();
    expect(() => assertMediaUpload('video/mp4', 'image')).toThrow();
  });

  it('ép đuôi file theo mime', () => {
    expect(buildMediaFileName('evil.html', 'png')).toMatch(/^\d+-evil\.png$/);
  });

  it('giới hạn kích thước và từ chối dữ liệu rỗng', () => {
    expect(decodeBase64Upload('data:image/png;base64,aGVsbG8=', 10).length).toBe(5);
    expect(() => decodeBase64Upload('aGVsbG8=', 3)).toThrow();
    expect(() => decodeBase64Upload('', 10)).toThrow();
  });

  it('chỉ media được hiển thị inline', () => {
    expect(isInlineSafeFilePath('/x/a.JPG')).toBe(true);
    expect(isInlineSafeFilePath('/x/a.html')).toBe(false);
  });
});

describe('storage: nhận diện URL Cloudinary/local', () => {
  const ENV_KEYS = ['CLOUD_NAME', 'CLOUD_API_KEY', 'CLOUD_API_SECRET', 'CLOUDINARY_URL', 'CLOUDINARY_FOLDER', 'AWS_S3_BUCKET'];
  const saved: Record<string, string | undefined> = {};

  beforeAll(() => {
    for (const key of ENV_KEYS) saved[key] = process.env[key];
    for (const key of ENV_KEYS) delete process.env[key];
    process.env.CLOUD_NAME = 'demo-cloud';
    process.env.CLOUD_API_KEY = 'key';
    process.env.CLOUD_API_SECRET = 'secret';
  });
  afterAll(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  // Nạp sau khi đặt env (module đọc env lúc gọi hàm nên import tĩnh vẫn được).
  const { getStorageDriver, isStoredUnder, uploadKeyFromUrl } = require('./storage');

  it('ưu tiên Cloudinary khi có đủ key', () => {
    expect(getStorageDriver()).toBe('cloudinary');
  });

  it('đọc key từ URL Cloudinary của chính cloud này', () => {
    const url = 'https://res.cloudinary.com/demo-cloud/image/upload/v1712345/chatrealtime/uploads/posts/7/123-a.png';
    expect(uploadKeyFromUrl(url)).toBe('uploads/posts/7/123-a.png');
    expect(isStoredUnder(url, 'uploads/posts/7/')).toBe(true);
    expect(isStoredUnder(url, 'uploads/posts/8/')).toBe(false);
  });

  it('bỏ qua URL của cloud khác hoặc ngoài thư mục gốc', () => {
    expect(uploadKeyFromUrl('https://res.cloudinary.com/other/image/upload/v1/chatrealtime/uploads/posts/7/a.png')).toBeNull();
    expect(uploadKeyFromUrl('https://res.cloudinary.com/demo-cloud/image/upload/v1/khac/uploads/posts/7/a.png')).toBeNull();
  });

  it('vẫn nhận URL local cũ', () => {
    expect(uploadKeyFromUrl('/uploads/avatars/5/x.jpg')).toBe('uploads/avatars/5/x.jpg');
  });
});
