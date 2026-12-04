const mongoose = require('mongoose');
const schema = new mongoose.Schema({
  title: { type: String, required: true, trim: true, maxlength: 200 },
  category: { type: String, required: true, trim: true, maxlength: 100 },
  content: { type: String, required: true, maxlength: 50000 },
  visibility: { type: String, enum: ['public', 'members', 'staff'], default: 'public' },
  status: { type: String, enum: ['draft', 'published'], default: 'draft' },
  resources: [{
    label: { type: String, required: true, maxlength: 150 },
    url: { type: String, required: true, maxlength: 2000 },
    type: { type: String, enum: ['link', 'image'], default: 'link' },
  }],
}, { timestamps: true });
schema.index({ status: 1, visibility: 1, category: 1 });
module.exports = mongoose.model('HelpArticle', schema);
