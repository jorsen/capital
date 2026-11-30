const itemCategoriesState = { list: [], search: '', byKey: new Map() };

async function loadItemCategories() {
  itemCategoriesState.list = await api('/api/item-categories');
  itemCategoriesState.byKey = new Map();
  refreshItemDatalist();
}

// The item-list entry for a loot record's item name, for its icon. Forgiving
// about case, spaces and punctuation ("Pitch Black ..." = "Pitch-black ..."),
// and a "(Bound)" copy uses its item's icon. Null when the item isn't listed.
const itemKey = (name) => String(name || '').replace(/\s*\(bound\)\s*$/i, '').toLowerCase().replace(/[^a-z0-9À-￿]/g, '');
function findItemCategory(name) {
  // Rebuilt only when the list itself changes (loaded, item added/removed).
  if (itemCategoriesState.keyedList !== itemCategoriesState.list) {
    itemCategoriesState.keyedList = itemCategoriesState.list;
    itemCategoriesState.byKey = new Map();
    for (const c of itemCategoriesState.list) {
      const k = itemKey(c.name);
      // Prefer an entry that has an icon when two names fold together.
      if (!itemCategoriesState.byKey.has(k) || (!itemCategoriesState.byKey.get(k).iconUrl && c.iconUrl)) itemCategoriesState.byKey.set(k, c);
    }
  }
  return itemCategoriesState.byKey.get(itemKey(name)) || null;
}

function refreshItemDatalist() {
  document.getElementById('itemCategoriesList').innerHTML = itemCategoriesState.list
    .map((c) => `<option value="${escapeHtml(c.name)}">`)
    .join('');
}

function openManageItemsModal() {
  itemCategoriesState.search = '';
  itemCategoriesState.page = 0;
  document.getElementById('itemCategorySearchInput').value = '';
  renderItemCategoryList();
  document.getElementById('manageItemsModal').classList.remove('hidden');
}

// The item list has ~1,700 entries (every Night Crows item of Rare grade or
// better): shown 50 at a time, so the modal opens fast and loads 50 icons,
// not all of them. Search covers the whole list.
const ITEM_PAGE_SIZE = 50;

function renderItemCategoryPager(total, page, pages) {
  let pager = document.getElementById('itemCategoryPager');
  if (!pager) {
    pager = document.createElement('div');
    pager.id = 'itemCategoryPager';
    pager.style.cssText = 'display:flex; align-items:center; justify-content:space-between; gap:8px; margin:-6px 0 12px; font-size:12px; color:var(--text-muted);';
    document.getElementById('itemCategoryList').after(pager);
  }
  pager.classList.toggle('hidden', total <= ITEM_PAGE_SIZE);
  const from = page * ITEM_PAGE_SIZE + 1, to = Math.min(total, (page + 1) * ITEM_PAGE_SIZE);
  pager.innerHTML = `
    <button type="button" class="btn small" data-item-page="-1" ${page <= 0 ? 'disabled' : ''}>‹ Previous</button>
    <span>Showing ${from.toLocaleString()}–${to.toLocaleString()} of ${total.toLocaleString()} · page ${page + 1} of ${pages}</span>
    <button type="button" class="btn small" data-item-page="1" ${page >= pages - 1 ? 'disabled' : ''}>Next ›</button>`;
  pager.querySelectorAll('[data-item-page]').forEach((btn) => {
    btn.addEventListener('click', () => {
      itemCategoriesState.page = page + Number(btn.getAttribute('data-item-page'));
      renderItemCategoryList();
      document.getElementById('itemCategoryList').scrollTop = 0;
    });
  });
}

function renderItemCategoryList() {
  const list = document.getElementById('itemCategoryList');
  const query = itemCategoriesState.search.trim().toLowerCase();
  const filtered = query ? itemCategoriesState.list.filter((c) => c.name.toLowerCase().includes(query)) : itemCategoriesState.list;
  const all = filtered.slice().sort((a, b) => a.name.localeCompare(b.name));
  const pages = Math.max(1, Math.ceil(all.length / ITEM_PAGE_SIZE));
  const page = Math.min(Math.max(0, itemCategoriesState.page || 0), pages - 1);
  itemCategoriesState.page = page;
  const sorted = all.slice(page * ITEM_PAGE_SIZE, (page + 1) * ITEM_PAGE_SIZE);

  document.getElementById('itemCategorySearchEmpty').classList.toggle('hidden', all.length !== 0 || itemCategoriesState.list.length === 0);
  renderItemCategoryPager(all.length, page, pages);

  list.innerHTML = sorted
    .map(
      (c) => `
      <li style="display:flex; gap:8px; align-items:center; flex-wrap:wrap; ${c.hidden ? 'opacity:0.5;' : ''}" data-category-id="${c.id}">
        <span class="item-icon-preview">${itemIconImg(c.iconUrl, c.name, 36)}</span>
        <input type="text" value="${escapeHtml(c.name)}" class="category-name-input" style="flex:1 1 160px; min-width:0;">
        <input type="text" value="${escapeHtml(c.iconUrl || '')}" class="category-icon-input" placeholder="Icon URL (optional)" style="flex:1 1 200px; min-width:0;">
        <button class="btn small" data-save-category="${c.id}">${t('common.save')}</button>
        <button class="btn small" data-toggle-hidden="${c.id}" title="${c.hidden ? 'Show in item picker' : 'Hide from item picker'}">${c.hidden ? 'Show' : 'Hide'}</button>
        <button class="icon-btn" data-delete-category="${c.id}" title="Delete item">✕</button>
      </li>`
    )
    .join('');

  list.querySelectorAll('[data-save-category]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const li = btn.closest('[data-category-id]');
      const id = li.getAttribute('data-category-id');
      const name = li.querySelector('.category-name-input').value;
      const iconUrl = li.querySelector('.category-icon-input').value;
      try {
        const updated = await api(`/api/item-categories/${id}`, {
          method: 'PUT',
          body: JSON.stringify({ name, iconUrl }),
        });
        const cat = itemCategoriesState.list.find((c) => c.id === id);
        Object.assign(cat, updated);
        refreshItemDatalist();
        toast(`Renamed to "${updated.name}"`);
        renderItemCategoryList();
      } catch (err) {
        toast(err.message);
      }
    });
  });

  list.querySelectorAll('[data-toggle-hidden]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.getAttribute('data-toggle-hidden');
      const cat = itemCategoriesState.list.find((c) => c.id === id);
      try {
        const updated = await api(`/api/item-categories/${id}`, {
          method: 'PUT',
          body: JSON.stringify({ hidden: !cat.hidden }),
        });
        Object.assign(cat, updated);
        refreshItemDatalist();
        renderItemCategoryList();
        toast(cat.hidden ? `${cat.name} hidden from item picker` : `${cat.name} visible again`);
      } catch (err) {
        toast(err.message);
      }
    });
  });

  list.querySelectorAll('[data-delete-category]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.getAttribute('data-delete-category');
      const cat = itemCategoriesState.list.find((c) => c.id === id);
      if (!confirm(`Remove "${cat.name}" from the item list?`)) return;
      await api(`/api/item-categories/${id}`, { method: 'DELETE' });
      itemCategoriesState.list = itemCategoriesState.list.filter((c) => c.id !== id);
      refreshItemDatalist();
      renderItemCategoryList();
      toast('Item removed');
    });
  });
}

document.getElementById('addItemCategoryForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  try {
    const category = await api('/api/item-categories', {
      method: 'POST',
      body: JSON.stringify({ name: fd.get('name') }),
    });
    itemCategoriesState.list = [...itemCategoriesState.list, category];
    refreshItemDatalist();
    e.target.reset();
    renderItemCategoryList();
    toast(`${category.name} added`);
  } catch (err) {
    toast(err.message);
  }
});

document.getElementById('itemCategorySearchInput').addEventListener('input', (e) => {
  itemCategoriesState.search = e.target.value;
  itemCategoriesState.page = 0; // a new search starts at its first page
  renderItemCategoryList();
});

document.getElementById('manageItemsBtnLoot').addEventListener('click', openManageItemsModal);
document.getElementById('manageItemsBtnSession').addEventListener('click', openManageItemsModal);
document.getElementById('manageItemsBtnCave').addEventListener('click', openManageItemsModal);
document.getElementById('manageItemsBtnCaveSession').addEventListener('click', openManageItemsModal);
document.getElementById('manageItemsBtnCaveDate').addEventListener('click', openManageItemsModal);
document.getElementById('manageItemsBtnCaveReport').addEventListener('click', openManageItemsModal);
document.getElementById('manageItemsBtnCaveLootList').addEventListener('click', openManageItemsModal);
document.getElementById('manageItemsBtnCaveSalary').addEventListener('click', openManageItemsModal);

loadItemCategories().catch((err) => toast(err.message));
