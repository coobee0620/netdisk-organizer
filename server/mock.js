'use strict';
/**
 * 演示模式数据源（无需申请开放平台即可体验全部功能）。
 * 与 BaiduClient 保持相同的方法签名，所有操作只修改内存中的模拟数据，
 * 界面上会明确标注“演示数据”，不会触碰真实网盘。
 */

const crypto = require('node:crypto');

function seeded(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x4294967296;
  };
}

class MockClient {
  constructor() {
    this.isMock = true;
    this.nodes = new Map(); // path -> entry
    this.quota_ = { total: 2 * 1024 ** 4, used: 0 };
    this._seed();
  }

  _put(path, { isdir, size = 0, category = 6, md5 = '', name, mtime }) {
    const entry = {
      fs_id: String(crypto.createHash('md5').update(path).digest('hex').slice(0, 15)),
      path,
      name: name ?? path.split('/').filter(Boolean).pop(),
      isdir: !!isdir,
      size,
      category,
      md5,
      ctime: mtime ?? 1_600_000_000,
      mtime: mtime ?? 1_600_000_000,
      empty: isdir ? true : undefined,
      thumbs: null,
    };
    this.nodes.set(path, entry);
    if (!isdir) this.quota_.used += size;
    return entry;
  }

  _dir(p) {
    this._put(p, { isdir: true });
  }

  _file(p, size, category, md5Key, mtime) {
    const md5 = md5Key ? crypto.createHash('md5').update(md5Key).digest('hex') : crypto.createHash('md5').update(p).digest('hex');
    this._put(p, { isdir: false, size, category, md5, mtime });
  }

  _seed() {
    const now = Date.now() / 1000;
    const day = 86400;
    this._dir('/');
    const dirs = [
      '/我的应用数据', '/我的应用数据/netdisk-organizer',
      '/工作', '/工作/项目A', '/工作/项目A/素材', '/工作/项目B', '/工作/合同',
      '/学习', '/学习/课件', '/学习/电子书',
      '/下载', '/下载/2023', '/下载/2024',
      '/照片', '/照片/旅行', '/照片/家庭',
      '/视频', '/视频/电影', '/视频/教程',
      '/音乐',
      '/备份', '/备份/旧手机', '/备份/旧手机/DCIM',
      '/微信文件', '/temp', '/temp/tmp',
      '/新建文件夹', '/新建文件夹 (1)', '/新建文件夹 (2)', '/空文件夹', '/待整理',
    ];
    dirs.forEach((d) => this._dir(d));

    // 根目录散落文件（典型的“没整理”状态）
    const rootFiles = [
      ['报告.docx', 1_200_000, 4, 'report'], ['报告 - 副本.docx', 1_200_000, 4, 'report'],
      ['年终总结.pptx', 15_000_000, 4, 'ppt'], ['简历.pdf', 800_000, 4, 'resume'], ['简历 (1).pdf', 800_000, 4, 'resume'],
      ['IMG_2023_0521.jpg', 3_500_000, 3, 'img1'], ['IMG_2023_0521 (1).jpg', 3_500_000, 3, 'img1'], ['IMG_2024_0101.jpg', 4_100_000, 3, 'img2'],
      ['家庭聚会.MOV', 1.8 * 1024 ** 3, 1, 'mov'], ['演示.mp4', 700 * 1024 ** 2, 1, 'mp4'],
      ['歌曲.mp3', 9_000_000, 2, 'song'], ['安装包.exe', 2.2 * 1024 ** 3, 5, 'exe'],
      ['素材包.zip', 650 * 1024 ** 2, 6, 'zip1'], ['dataset.tar.gz', 8 * 1024 ** 3, 6, 'ds'],
      ['笔记.md', 12_000, 4, 'md'], ['数据表.xlsx', 2_300_000, 4, 'xls'],
      ['电影.魔戒3.mkv', 4.5 * 1024 ** 3, 1, 'mkv'], ['Setup.dmg', 180 * 1024 ** 2, 5, 'dmg'],
      ['发票.pdf', 300_000, 4, 'inv1'], ['发票 (1).pdf', 300_000, 4, 'inv1'],
    ];
    rootFiles.forEach(([n, s, c, k], i) => this._file('/' + n, s, c, k, now - (i + 3) * day));

    const sub = (base, list) => list.forEach(([n, s, c, k], i) => this._file(base + '/' + n, s, c, k, now - (i + 10) * day));
    sub('/工作/项目A', [['方案 v1.docx', 900_000, 4, 'a1'], ['方案 v2.docx', 1_100_000, 4, 'a2'], ['方案 v2 最终.docx', 1_100_000, 4, 'a2'], ['预算.xlsx', 400_000, 4, 'a3']]);
    sub('/工作/项目A/素材', [['logo.png', 200_000, 3, 'l1'], ['banner.jpg', 1_400_000, 3, 'b1'], ['海报.psd', 120_000_000, 3, 'psd']]);
    sub('/工作/合同', [['合同-甲公司.pdf', 500_000, 4, 'c1'], ['合同-乙公司.pdf', 520_000, 4, 'c2']]);
    sub('/学习/课件', [['第1讲.pdf', 3_000_000, 4, 'k1'], ['第2讲.pdf', 3_200_000, 4, 'k2'], ['笔记.pdf', 200_000, 4, 'k3']]);
    sub('/学习/电子书', [['三体.epub', 2_000_000, 4, 'e1'], ['三体.epub', 2_000_000, 4, 'e1']]);
    sub('/下载/2023', [['微信图片_001.png', 2_200_000, 3, 'w1'], ['微信图片_002.png', 1_900_000, 3, 'w2'], ['软件.zip', 300 * 1024 ** 2, 6, 'z2']]);
    sub('/下载/2024', [['微信图片_001.png', 2_200_000, 3, 'w1'], ['IMG_2023_0521.jpg', 3_500_000, 3, 'img1'], ['安装包.exe', 2.2 * 1024 ** 3, 5, 'exe']]);
    sub('/照片/旅行', [['DSC_0001.JPG', 5_000_000, 3, 't1'], ['DSC_0002.JPG', 5_100_000, 3, 't2'], ['DSC_0003.JPG', 4_800_000, 3, 't3']]);
    sub('/照片/家庭', [['IMG_2023_0521.jpg', 3_500_000, 3, 'img1'], ['全家福.jpg', 6_000_000, 3, 'f1']]);
    sub('/视频/电影', [['电影.魔戒3.mkv', 4.5 * 1024 ** 3, 1, 'mkv'], ['电影.魔戒1.mkv', 4.1 * 1024 ** 3, 1, 'm1']]);
    sub('/视频/教程', [['第01集.mp4', 400 * 1024 ** 2, 1, 'v1'], ['第02集.mp4', 420 * 1024 ** 2, 1, 'v2']]);
    sub('/音乐', [['歌曲.mp3', 9_000_000, 2, 'song'], ['轻音乐.flac', 40_000_000, 2, 'fl']]);
    sub('/备份/旧手机/DCIM', Array.from({ length: 12 }, (_, i) => [`IMG_2022_0${String(i + 1).padStart(2, '0')}.jpg`, 3_000_000 + i * 100_000, 3, 'old' + i]));
    sub('/微信文件', [['微信文件.docx', 300_000, 4, 'wx1'], ['收款码.png', 80_000, 3, 'wx2']]);
    sub('/temp/tmp', [['cache.bin', 900 * 1024 ** 2, 6, 'cache']]);
  }

  _children(dir) {
    const base = dir === '/' ? '/' : dir.replace(/\/$/, '') + '/';
    return [...this.nodes.values()].filter((n) => n.path !== '/' && n.path.startsWith(base) && !n.path.slice(base.length).includes('/'));
  }

  _touchParents(path) {
    const parts = path.split('/').filter(Boolean);
    for (let i = parts.length - 1; i >= 0; i--) {
      const p = '/' + parts.slice(0, i).join('/');
      const node = this.nodes.get(p);
      if (node) node.empty = this._children(p).length === 0;
    }
  }

  async listAll(dir) {
    await new Promise((r) => setTimeout(r, 60));
    const d = dir === '/' ? '/' : dir.replace(/\/$/, '');
    if (!this.nodes.has(d)) {
      const e = new Error('文件或目录不存在');
      e.errno = -9;
      throw e;
    }
    return this._children(d).map((n) => ({ ...n }));
  }

  async listPage(dir, opts) {
    return this.listAll(dir, opts);
  }

  async search(key, { dir = '/', page = 1, num = 200 } = {}) {
    const k = String(key).toLowerCase();
    const base = dir === '/' ? '/' : dir.replace(/\/$/, '') + '/';
    const all = [...this.nodes.values()].filter((n) => !n.isdir && n.path !== '/' && (dir === '/' || n.path.startsWith(base)) && n.name.toLowerCase().includes(k));
    const start = (page - 1) * num;
    return { list: all.slice(start, start + num).map((n) => ({ ...n })), hasMore: all.length > start + num };
  }

  async quota() {
    return { errno: 0, total: this.quota_.total, used: this.quota_.used };
  }

  async mkdir(p, rtype = 0) {
    await new Promise((r) => setTimeout(r, 40));
    if (this.nodes.has(p)) {
      if (rtype === 1) return this.mkdir(p + '_new', 0);
      const e = new Error('文件或目录已存在');
      e.errno = -8;
      throw e;
    }
    this._put(p, { isdir: true, mtime: Date.now() / 1000 });
    this._touchParents(p);
    return { errno: 0, path: p, isdir: 1 };
  }

  async ensureDir(p, { onCreated } = {}) {
    const created = [];
    const parts = p.split('/').filter(Boolean);
    let cur = '';
    for (const part of parts) {
      cur += '/' + part;
      if (!this.nodes.has(cur)) {
        await this.mkdir(cur, 0);
        created.push(cur);
        onCreated && onCreated(cur);
      }
    }
    return created;
  }

  _move(src, destDir, newName) {
    const node = this.nodes.get(src);
    if (!node) return -9;
    const target = destDir.replace(/\/$/, '') + '/' + (newName || node.name);
    if (this.nodes.has(target)) return -8;
    const isLoop = target.startsWith(src + '/') || target === src;
    if (isLoop) return -3;
    const moves = [...this.nodes.values()].filter((n) => n.path === src || n.path.startsWith(src + '/'));
    for (const n of moves) {
      this.nodes.delete(n.path);
      n.path = target + n.path.slice(src.length);
      n.name = n.path.split('/').pop();
      this.nodes.set(n.path, n);
    }
    return 0;
  }

  async filemanager(opera, filelist, { ondup = 'fail' } = {}) {
    await new Promise((r) => setTimeout(r, 120));
    const info = [];
    for (const item of filelist) {
      let errno = 0;
      if (opera === 'move') {
        errno = this._move(item.path, item.dest, item.newname);
      } else if (opera === 'rename') {
        const node = this.nodes.get(item.path);
        if (!node) errno = -9;
        else {
          const target = item.path.slice(0, item.path.lastIndexOf('/') + 1) + item.newname;
          if (this.nodes.has(target)) errno = -8;
          else errno = this._move(item.path, item.path.slice(0, item.path.lastIndexOf('/')), item.newname);
        }
      } else if (opera === 'delete') {
        const p = typeof item === 'string' ? item : item.path;
        const node = this.nodes.get(p);
        if (!node) errno = -9;
        else {
          for (const n of [...this.nodes.values()]) {
            if (n.path === p || n.path.startsWith(p + '/')) {
              this.quota_.used -= n.size || 0;
              this.nodes.delete(n.path);
            }
          }
          this._touchParents(p);
        }
      } else if (opera === 'copy') {
        const node = this.nodes.get(item.path);
        if (!node) errno = -9;
        else {
          const target = item.dest.replace(/\/$/, '') + '/' + (item.newname || node.name);
          this._put(target, { isdir: node.isdir, size: node.size, category: node.category, md5: node.md5, mtime: node.mtime });
        }
      }
      info.push({ errno, path: typeof item === 'string' ? item : item.path });
    }
    return { info, taskid: null, raw: { errno: 0 } };
  }
}

module.exports = { MockClient };
