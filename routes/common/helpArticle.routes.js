const express = require('express');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const Article = require('../../models/common/HelpArticle');
const Customer = require('../../models/customer/customerModel');
const Shipper = require('../../models/shipper/shipperModel');
const adminAuth = require('../../middleware/admin/adminAuth');
const { requireAdminPermission } = require('../../middleware/admin/permissionMiddleware');
const { readerFilter, articleInput } = require('../../utils/helpArticlePolicy');
const upload = require('../../middleware/chatUploadMiddleware');
const cloudinary = require('../../config/cloudinary');
const router = express.Router();
const admin = express.Router();

// Access is checked on the server for lists AND direct article URLs.
router.use(async (req, res, next) => {
  req.helpMember = false;
  if (!req.headers.authorization) return next();
  try {
    const match = /^Bearer (\S+)$/.exec(req.headers.authorization);
    if (!match) throw new Error('Invalid token');
    const decoded = jwt.verify(match[1], process.env.JWT_SECRET);
    const Model = decoded.role === 'shipper' ? Shipper : decoded.role === 'customer' ? Customer : null;
    if (!Model) throw new Error('Invalid role');
    const user = await Model.findById(decoded.id).select('isActive').lean();
    if (!user?.isActive) throw new Error('Inactive account');
    req.helpMember = true;
    next();
  } catch { res.status(401).json({ message: 'Please sign in again to view member help.' }); }
});
function listFilter(query, base = {}) {
  const filter = { ...base };
  if (typeof query.category === 'string' && query.category.trim()) filter.category = query.category.trim();
  if (typeof query.search === 'string' && query.search.trim()) {
    const regex = query.search.trim().slice(0, 200).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    filter.$or = ['title', 'content', 'category'].map(key => ({ [key]: { $regex: regex, $options: 'i' } }));
  }
  return filter;
}
router.use((req, res, next) => { res.set('Cache-Control', 'private, no-store'); next(); });
router.get('/', async (req, res) => {
  const access = readerFilter(req.helpMember);
  const filter = listFilter(req.query, access);
  const page = Math.max(1, Math.min(10000, parseInt(req.query.page, 10) || 1));
  const [articles, total, categories] = await Promise.all([
    Article.find(filter).select('title category visibility updatedAt').sort({ updatedAt: -1 }).skip((page - 1) * 20).limit(20).lean(),
    Article.countDocuments(filter), Article.distinct('category', access),
  ]);
  res.json({ articles, total, page, categories: categories.sort() });
});
router.get('/:id', async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ message: 'Article not found' });
  const article = await Article.findOne({ _id: req.params.id, ...readerFilter(req.helpMember) }).lean();
  if (!article) return res.status(404).json({ message: 'Article not found or unavailable for your account.' });
  res.json({ article });
});
admin.use(adminAuth, requireAdminPermission('support:list'));
admin.post('/upload-image', upload.single('upload'), async (req, res, next) => {
  try {
    if (!req.file || !req.file.mimetype.startsWith('image/')) return res.status(400).json({ message: 'Choose an image to upload.' });
    const result = await new Promise((resolve, reject) => {
      const stream = cloudinary.uploader.upload_stream({ folder: 'horseshipt/help-articles', resource_type: 'image' }, (error, uploaded) => error ? reject(error) : resolve(uploaded));
      stream.end(req.file.buffer);
    });
    res.json({ url: result.secure_url });
  } catch (error) { next(error); }
});
admin.get('/', async (req, res) => {
  const page = Math.max(1, Math.min(10000, parseInt(req.query.page, 10) || 1));
  const filter = listFilter(req.query);
  const [articles, total] = await Promise.all([
    Article.find(filter).sort({ updatedAt: -1 }).skip((page - 1) * 20).limit(20).lean(),
    Article.countDocuments(filter),
  ]);
  res.json({ articles, total, page });
});
admin.post('/', async (req, res, next) => {
  try { res.status(201).json({ article: await Article.create(articleInput(req.body)) }); }
  catch (error) { if (error.status) return res.status(error.status).json({ message: error.message }); next(error); }
});
admin.put('/:id', async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ message: 'Article not found' });
    const article = await Article.findByIdAndUpdate(req.params.id, articleInput(req.body), { new: true, runValidators: true });
    if (!article) return res.status(404).json({ message: 'Article not found' });
    res.json({ article });
  } catch (error) { if (error.status) return res.status(error.status).json({ message: error.message }); next(error); }
});
module.exports = { publicHelpRouter: router, adminHelpRouter: admin };
