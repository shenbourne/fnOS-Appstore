(function () {
  'use strict';

  const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
  const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  const put = (object, key, value) => Object.defineProperty(object, key, {
    value, enumerable: true, configurable: true, writable: true
  });
  const clone = value => {
    if (Array.isArray(value)) return value.map(clone);
    if (!record(value)) return value;
    const result = {};
    for (const [key, item] of Object.entries(value)) put(result, key, clone(item));
    return result;
  };
  const equal = (left, right) => {
    if (Object.is(left, right)) return true;
    if (Array.isArray(left) || Array.isArray(right)) {
      return Array.isArray(left) && Array.isArray(right) && left.length === right.length &&
        left.every((item, index) => equal(item, right[index]));
    }
    if (!record(left) || !record(right)) return false;
    const keys = Object.keys(left);
    return keys.length === Object.keys(right).length && keys.every(key => own(right, key) && equal(left[key], right[key]));
  };
  const text = value => value == null ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value);
  const displayOnly = field => ['group', 'heading', 'note', 'separator'].includes(field.type);

  function normalizeField(original) {
    const field = clone(original);
    const settings = own(field, 'key');
    const key = settings ? field.key : field.name;
    let type = field.type;
    if (!type) type = Array.isArray(field.choices) ? 'select' :
      typeof field.value === 'boolean' ? 'boolean' : typeof field.value === 'number' ? 'number' : 'text';
    if (['confirm', 'switch'].includes(type)) type = 'boolean';
    if (type === 'checkbox') type = 'multiselect';
    if (['input', 'string'].includes(type)) type = 'text';
    if (['rawlist', 'expand'].includes(type) || (!settings && type === 'list')) type = 'select';
    let value = field.value;
    if (settings && value == null) value = field.effective;
    if (value === undefined) value = field.default;
    if (value === undefined) {
      value = type === 'boolean' ? false : ['multiselect', 'list'].includes(type) ? [] : type === 'map' ? {} : '';
    }
    return {
      ...field, key, settings, type, value: clone(value),
      label: text(field.label ?? field.message ?? key ?? ''),
      description: text(field.description ?? field.message ?? ''),
      inherited: settings && field.inherited === true
    };
  }

  function normalizeChoices(choices = [], value, multiple = false) {
    const result = [];
    for (const original of Array.isArray(choices) ? choices : []) {
      if (record(original) && original.type === 'separator') continue;
      const choice = record(original) ? {
        ...clone(original),
        value: clone(own(original, 'value') ? original.value : original.name),
        name: text(original.name ?? original.label ?? original.value)
      } : { name: text(original), value: clone(original) };
      if (!result.some(item => equal(item.value, choice.value))) result.push(choice);
    }
    const selected = multiple ? (Array.isArray(value) ? value : value === undefined ? [] : [value]) : [value];
    for (const saved of selected) {
      if (saved !== undefined && !result.some(item => equal(item.value, saved))) {
        result.push({ name: `${text(saved) || '空值'}（原值，当前不可选）`, value: clone(saved), unknown: true });
      }
    }
    return result;
  }

  function parseList(value) {
    return Array.isArray(value) ? clone(value) : String(value ?? '').split(/[,\r\n]+/).map(item => item.trim()).filter(Boolean);
  }

  function mapToRows(value) {
    return Object.entries(record(value) ? value : {}).map(([key, item]) => ({
      key, text: text(item), originalText: text(item), value: clone(item)
    }));
  }

  function rowsToMap(rows) {
    const result = {};
    for (const row of rows) {
      const key = String(row.key ?? '');
      const value = String(row.text ?? '');
      if (!key.trim()) {
        if (value) throw new Error('请填写映射键名称');
        continue;
      }
      if (own(result, key)) throw new Error(`映射键名称重复：${key}`);
      put(result, key, own(row, 'originalText') && value === row.originalText ? clone(row.value) : value);
    }
    return result;
  }

  function validate(field, value) {
    if (field.required && (value == null || (typeof value === 'string' && !value.trim()) ||
      (Array.isArray(value) && !value.length))) throw new Error('请填写必填字段');
    if (field.type === 'number') {
      if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('请输入有效数字');
      if (field.integer && !Number.isInteger(value)) throw new Error('请输入整数');
      if (field.min !== undefined && value < field.min) throw new Error(`数字不能小于 ${field.min}`);
      if (field.max !== undefined && value > field.max) throw new Error(`数字不能大于 ${field.max}`);
    }
    if (field.type === 'boolean' && typeof value !== 'boolean') throw new Error('请选择布尔值');
    if (['text', 'password', 'textarea'].includes(field.type) && typeof value !== 'string') throw new Error('请输入文本');
    if (field.type === 'multiselect' && !Array.isArray(value)) throw new Error('请选择多选值');
    if (field.type === 'list' && !Array.isArray(value)) throw new Error('请填写列表');
    if (field.type === 'map' && !record(value)) throw new Error('请填写映射配置');
  }

  function sameValue(field, left, right) {
    if (field.type === 'list') return equal(parseList(left), parseList(right));
    if (field.type === 'multiselect') {
      const items = value => Array.isArray(value) ? value : value == null ? [] : [value];
      const leftItems = items(left), rightItems = items(right);
      return leftItems.length === rightItems.length && leftItems.every(item => rightItems.some(other => equal(item, other)));
    }
    return equal(left, right);
  }

  function createModel(fields, { scope = 'global', inheritOnEmpty = false } = {}) {
    if (!['global', 'provider', 'profile'].includes(scope)) throw new Error('设置范围无效');
    let definitions = [];
    const states = new Map();
    const changed = state => state.inherited !== state.baseInherited ||
      (!state.inherited && (Boolean(state.error) || !sameValue(state.field, state.value, state.baseValue)));
    const errorFor = state => {
      if (state.inherited) return '';
      if (state.error) return state.error;
      if (changed(state)) {
        try { validate(state.field, state.value); } catch (error) { return error.message; }
      }
      return '';
    };
    const active = () => definitions.filter(field => !displayOnly(field) && field.visible !== false).map(field => states.get(field.key));
    const stateFor = key => {
      const state = states.get(key);
      if (!state || !definitions.includes(state.field) || state.field.visible === false) throw new Error(`字段不可编辑：${key}`);
      return state;
    };
    const collect = settings => {
      const result = {};
      for (const state of active()) {
        if (state.field.settings !== settings || !changed(state)) continue;
        if (!state.inherited && state.error) throw new Error(state.error);
        if (!state.inherited) validate(state.field, state.value);
        put(result, state.field.key, settings
          ? state.inherited ? { inherit: true } : { value: clone(state.value) }
          : clone(state.value));
      }
      return result;
    };
    const model = {
      scope,
      inheritOnEmpty: inheritOnEmpty && scope !== 'global',
      fields: () => definitions.map(clone),
      get: key => {
        const state = stateFor(key);
        return { ...clone(state), error: errorFor(state) };
      },
      values: () => collect(false),
      changes: () => collect(true),
      isDirty: () => active().some(changed),
      allValues() {
        const result = {};
        for (const state of active()) {
          if (!state.field.settings) put(result, state.field.key, clone(state.value));
        }
        return result;
      },
      errors() {
        const errors = {};
        for (const state of active()) {
          const error = errorFor(state);
          if (error) put(errors, state.field.key, error);
        }
        return errors;
      },
      set(key, value) {
        const state = stateFor(key);
        if (model.inheritOnEmpty && state.field.settings && !state.field.disabled) {
          const empty = value == null || value === '' ||
            (Array.isArray(value) && value.length === 0) ||
            (record(value) && Object.keys(value).length === 0);
          if (empty) {
            state.inherited = true;
            state.error = '';
            delete state.raw;
            return;
          }
          validate(state.field, value);
          state.inherited = false;
        }
      if (state.inherited || state.field.disabled) throw new Error('字段当前不可编辑');
        validate(state.field, value);
        state.value = clone(value);
        state.error = '';
        delete state.raw;
      },
      invalidate(key, message, raw) {
        const state = stateFor(key);
        if (model.inheritOnEmpty && state.field.settings) state.inherited = false;
        state.error = text(message);
        state.raw = clone(raw);
      },
      inherit(key, inherited) {
        const state = stateFor(key);
        if (!state.field.settings || scope === 'global') throw new Error('当前字段不支持继承切换');
        state.inherited = Boolean(inherited);
      },
      resetDirty() {
        collect(false);
        collect(true);
        for (const state of active()) {
          state.baseValue = clone(state.value);
          state.baseInherited = state.inherited;
        }
      },
      update(nextFields) {
        const next = nextFields.map(normalizeField);
        const keys = new Set();
        for (const field of next) {
          if (displayOnly(field)) continue;
          if (typeof field.key !== 'string' || !field.key || keys.has(field.key)) throw new Error('字段名称无效或重复');
          keys.add(field.key);
          const previous = states.get(field.key);
          if (previous && previous.field.settings === field.settings && changed(previous)) {
            previous.field = field;
          } else {
            const inherited = field.settings && scope !== 'global' && field.inherited;
            states.set(field.key, {
              field, value: clone(field.value), baseValue: clone(field.value),
              inherited, baseInherited: inherited, error: ''
            });
          }
        }
        definitions = next;
        return model;
      }
    };
    return model.update(fields);
  }

  let identifier = 0;

  function mount(container, model, { onChange } = {}) {
    const document = container.ownerDocument || window.document;
    const nested = new Map();
    let editors = [], disabled = false, generation = 0;
    const element = (tag, className, content) => {
      const node = document.createElement(tag);
      if (className) node.className = className;
      if (content !== undefined) node.textContent = text(content);
      return node;
    };
    const safeCollect = collect => {
      try { return collect(); } catch { return {}; }
    };
    const notify = (field, extra = {}) => {
      const state = model.get(field.key);
      if (typeof onChange === 'function') onChange({
        field: field.key, value: clone(state.value), inherited: state.inherited,
        values: safeCollect(model.values), changes: safeCollect(model.changes),
        allValues: model.allValues(), dirty: model.isDirty(),
        valid: Object.keys(model.errors()).length === 0, errors: model.errors(), ...extra
      });
    };

    function draw() {
      const currentGeneration = ++generation;
      editors = [];
      container.replaceChildren();
      container.classList.toggle('form-fields-layout', true);
      const groups = new Map();
      let currentGroup = container;
      const groupFor = (label, description = '') => {
        const name = text(record(label) ? label.label ?? label.name : label);
        if (!groups.has(name)) {
          const group = element('details', 'form-group');
          group.open = true;
          group.append(element('summary', 'form-group-title', name || '配置'));
          if (description) group.append(element('p', 'hint form-group-hint', description));
          const content = element('div', 'form-group-fields');
          group.append(content);
          container.append(group);
          groups.set(name, content);
        }
        return groups.get(name);
      };
      for (const field of model.fields()) {
        if (field.visible === false) continue;
        if (displayOnly(field)) {
          if (field.type === 'group') currentGroup = groupFor(field.label, field.description);
          else currentGroup.append(element(field.type === 'note' ? 'p' : 'h4',
            'hint form-note', field.description || field.label));
          continue;
        }
        const parent = field.group ? groupFor(field.group, record(field.group) ? field.group.message : '') : currentGroup;
        const wrap = element('div', 'field form-field');
        wrap.dataset.field = field.key;
        const label = element('label', 'form-label', field.label + (field.required ? ' *' : ''));
        const controlId = `piclist-form-${++identifier}`;
        label.htmlFor = controlId;
        label.id = `${controlId}-label`;
        wrap.append(label);
        const controls = [];
        const automatic = model.inheritOnEmpty && field.settings;
        const parentValue = own(field, 'parentValue') ? field.parentValue :
          field.inherited ? field.effective : field.default;
        const parentText = field.type === 'boolean' ? (parentValue ? '开启' : '关闭') :
          field.type === 'select' ? normalizeChoices(field.choices, parentValue).find(choice => equal(choice.value, parentValue))?.name :
          field.type === 'list' ? parseList(parentValue).join('\n') :
          field.type === 'password' ? (parentValue ? '已设置' : '') : text(parentValue);
        let childController, inheritInput;
        const register = (node, locked = false) => {
          controls.push({ node, locked });
          return node;
        };
        const error = element('p', 'form-error');
        error.id = `${controlId}-error`;
        error.setAttribute('role', 'alert');
        error.hidden = true;
        const effective = field.settings ? element('p', 'hint form-effective') : null;
        const sync = () => {
          const state = model.get(field.key);
          const blocked = disabled || Boolean(field.disabled) || (state.inherited && !automatic);
          wrap.classList.toggle('form-inherited', automatic && state.inherited);
          for (const { node, locked } of controls) {
            node.disabled = blocked || locked;
            if (typeof node.setCustomValidity === 'function') node.setCustomValidity(state.inherited ? '' : state.error);
            node.setAttribute('aria-invalid', String(!state.inherited && Boolean(state.error)));
          }
          if (childController) childController.setDisabled(blocked);
          if (inheritInput) inheritInput.disabled = disabled || Boolean(field.disabled);
          error.textContent = state.inherited ? '' : state.error;
          error.hidden = !error.textContent;
          wrap.classList.toggle('form-invalid', !error.hidden);
          if (effective) {
            const confirmed = automatic && state.inherited ? parentValue :
              own(field, 'effective') ? field.effective : field.value;
            const shown = field.type === 'password' ? (confirmed ? '已设置' : '空值') :
              field.mapKind === 'transformer' ? `已配置 ${Object.keys(record(confirmed) ? confirmed : {}).length} 项` :
                text(confirmed) || '空值';
            effective.textContent = `当前有效值：${shown}`;
          }
        };
        const commit = (read, raw, extra) => {
          if (currentGeneration !== generation) return;
          try { model.set(field.key, read()); }
          catch (failure) { model.invalidate(field.key, failure.message, raw ? raw() : undefined); }
          sync();
          notify(field, extra);
        };
        if (field.settings && model.scope !== 'global' && !automatic) {
          const inheritLabel = element('label', 'form-inherit');
          inheritInput = element('input', 'form-inherit-input');
          inheritInput.type = 'checkbox';
          inheritInput.checked = model.get(field.key).inherited;
          inheritInput.setAttribute('aria-label', `${field.label}：继承上层设置`);
          inheritLabel.append(inheritInput, element('span', '', '继承上层设置'));
          inheritInput.addEventListener('change', () => {
            if (currentGeneration !== generation) return;
            model.inherit(field.key, inheritInput.checked);
            sync();
            notify(field);
          });
          wrap.append(inheritLabel);
        }
        const state = model.get(field.key);
        const value = automatic && state.inherited
          ? field.type === 'map' ? {} : field.type === 'multiselect' ? [] : ''
          : state.value;
        if (field.type === 'map' && field.mapKind === 'transformer') {
          const host = element('div', 'form-transformer');
          host.id = controlId;
          host.setAttribute('role', 'group');
          host.setAttribute('aria-labelledby', label.id);
          wrap.append(host);
          const declarations = (field.fields || []).map(original => {
            const child = clone(original);
            if (record(value) && own(value, child.name)) child.value = clone(value[child.name]);
            return child;
          });
          let entry = nested.get(field.key);
          if (!entry) {
            entry = { model: createModel(declarations) };
            nested.set(field.key, entry);
          } else entry.model.update(declarations);
          const mergedValue = () => {
            const base = model.get(field.key).baseValue;
            const merged = record(base) ? clone(base) : {};
            for (const [key, answer] of Object.entries(entry.model.values())) put(merged, key, answer);
            return merged;
          };
          if (!state.inherited && !field.disabled) {
            try { model.set(field.key, mergedValue()); }
            catch (failure) { model.invalidate(field.key, failure.message); }
          }
          childController = mount(host, entry.model, { onChange: event => {
            commit(mergedValue, null, { childField: event.field, answers: event.allValues });
          } });
          entry.controller = childController;
          if (!declarations.some(child => child.visible !== false && !displayOnly(child))) {
            host.append(element('p', 'hint form-note', '暂无可配置项。'));
          }
        } else if (field.type === 'map') {
          const map = element('div', 'form-map');
          map.id = controlId;
          map.setAttribute('role', 'group');
          map.setAttribute('aria-labelledby', label.id);
          const rowsHost = element('div', 'form-map-rows');
          const rows = state.raw || (automatic && state.inherited
            ? mapToRows(parentValue).map(row => ({ key: '', text: '', placeholderKey: row.key, placeholderText: row.text }))
            : mapToRows(value));
          const saveRows = () => commit(() => rowsToMap(rows), () => rows);
          const appendRow = row => {
            const line = element('div', 'form-map-row');
            const key = register(element('input', 'form-map-key form-control'));
            const answer = register(element('input', 'form-map-value form-control'));
            key.type = answer.type = 'text';
            key.value = row.key;
            answer.value = row.text;
            if (row.placeholderKey !== undefined) key.placeholder = row.placeholderKey;
            if (row.placeholderText !== undefined) answer.placeholder = row.placeholderText;
            key.setAttribute('aria-label', `${field.label}：键名称`);
            answer.setAttribute('aria-label', `${field.label}：值`);
            key.addEventListener('input', () => { row.key = key.value; saveRows(); });
            answer.addEventListener('input', () => { row.text = answer.value; saveRows(); });
            const remove = register(element('button', 'secondary form-map-remove', '删除'));
            remove.type = 'button';
            remove.setAttribute('aria-label', `删除${field.label}映射行`);
            remove.addEventListener('click', () => {
              const index = rows.indexOf(row);
              if (index < 0) return;
              rows.splice(index, 1);
              line.remove();
              saveRows();
            });
            line.append(key, answer, remove);
            rowsHost.append(line);
          };
          rows.forEach(appendRow);
          const add = register(element('button', 'secondary form-map-add', '添加映射'));
          add.type = 'button';
          add.addEventListener('click', () => {
            const row = { key: '', text: '' };
            rows.push(row);
            appendRow(row);
            sync();
          });
          map.append(rowsHost, add);
          wrap.append(map);
        } else if (field.type === 'multiselect') {
          const options = element('div', 'form-options');
          options.id = controlId;
          options.setAttribute('role', 'group');
          options.setAttribute('aria-labelledby', label.id);
          const selected = Array.isArray(value) ? value : value == null ? [] : [value];
          const choices = normalizeChoices(field.choices, selected, true);
          const boxes = [];
          for (const choice of choices) {
            const optionLabel = element('label', 'form-option');
            const box = register(element('input', 'form-control'), Boolean(choice.disabled));
            box.type = 'checkbox';
            box.checked = selected.some(item => equal(item, choice.value));
            box.id = `piclist-form-${++identifier}`;
            optionLabel.htmlFor = box.id;
            boxes.push(box);
            box.addEventListener('change', () => commit(() => choices.filter((item, index) => boxes[index].checked).map(item => item.value)));
            optionLabel.append(box, element('span', '', choice.name));
            options.append(optionLabel);
          }
          wrap.append(options);
        } else {
          const input = register(element(field.type === 'select' || (field.type === 'boolean' && automatic) ? 'select' :
            ['list', 'textarea'].includes(field.type) ? 'textarea' : 'input', 'form-control'));
          input.id = controlId;
          input.required = Boolean(field.required);
          input.setAttribute('aria-describedby', `${controlId}-hint ${controlId}-error`);
          if (automatic) input.placeholder = parentText || '未设置';
          else if (field.placeholder !== undefined) input.placeholder = text(field.placeholder);
          if (field.type === 'select' || (field.type === 'boolean' && automatic)) {
            const source = field.type === 'boolean' ? [{ name: '开启', value: true }, { name: '关闭', value: false }] : field.choices;
            const choices = automatic
              ? [{ name: `默认：${parentText || '未设置'}`, value: null }, ...normalizeChoices(source, state.value).filter(choice => choice.value !== '')]
              : normalizeChoices(source, value);
            const selectedValue = automatic && state.inherited ? null : value;
            for (const [index, choice] of choices.entries()) {
              const option = element('option', '', choice.name);
              option.value = String(index);
              option.selected = equal(choice.value, selectedValue);
              option.disabled = Boolean(choice.disabled);
              input.append(option);
            }
            input.value = String(choices.findIndex(choice => equal(choice.value, selectedValue)));
            input.addEventListener('change', () => commit(() => {
              const choice = choices[Number(input.value)];
              if (!choice || choice.disabled) throw new Error('请选择有效选项');
              return choice.value;
            }));
          } else if (field.type === 'boolean') {
            input.type = 'checkbox';
            input.checked = value === true;
            input.addEventListener('change', () => commit(() => input.checked));
          } else {
            if (input.tagName === 'INPUT') {
              input.type = field.type === 'number' ? 'number' : field.type === 'password' ? 'password' : 'text';
            }
            input.autocomplete = field.type === 'password' ? 'new-password' : 'off';
            if (field.type === 'number') {
              input.step = field.integer ? '1' : 'any';
              if (field.min !== undefined) input.min = field.min;
              if (field.max !== undefined) input.max = field.max;
            }
            input.value = state.raw !== undefined ? text(state.raw) : field.type === 'list' ? parseList(value).join('\n') : text(value);
            input.addEventListener('input', () => commit(() => {
              if (automatic && !input.value.trim() && !input.validity?.badInput) return null;
              if (field.type === 'list') return parseList(input.value);
              if (field.type !== 'number') return input.value;
              if (!input.value.trim() || input.validity?.badInput) throw new Error('请输入有效数字');
              return Number(input.value);
            }, () => input.value));
          }
          wrap.append(input);
        }
        const hint = element('p', 'hint form-hint', field.description + (field.unit ? ` 单位：${field.unit}` : ''));
        hint.id = `${controlId}-hint`;
        if (hint.textContent) wrap.append(hint);
        if (effective) wrap.append(effective);
        wrap.append(error);
        parent.append(wrap);
        editors.push(sync);
        sync();
      }
    }

    const controller = {
      values: model.values,
      changes: model.changes,
      isDirty: model.isDirty,
      allValues: model.allValues,
      resetDirty() {
        model.resetDirty();
        for (const field of model.fields()) {
          if (!displayOnly(field) && field.visible !== false && !model.get(field.key).inherited) {
            const entry = nested.get(field.key);
            if (entry) entry.model.resetDirty();
          }
        }
        editors.forEach(sync => sync());
      },
      update(fields) {
        model.update(fields);
        draw();
        return controller;
      },
      setValue(key, value) {
        model.set(key, value);
        draw();
        notify(model.get(key).field);
        return controller;
      },
      setDisabled(value) {
        disabled = Boolean(value);
        editors.forEach(sync => sync());
      }
    };
    draw();
    return controller;
  }

  function render(container, fields, { scope = 'global', inheritOnEmpty = scope !== 'global', onChange } = {}) {
    return mount(container, createModel(fields, { scope, inheritOnEmpty }), { onChange });
  }

  window.PicListForms = { render, normalizeField, normalizeChoices, createModel, mapToRows, rowsToMap, parseList };
})();
