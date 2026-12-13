/**
 * dsh-tool-adb 的浏览器端：往设置界面注册一个「ADB 管理」分区。
 *
 * 分区本身只渲染一个 iframe，指向宿主提供的 /dsha-adb/panel。
 * 所有真实逻辑（设备、开关、日志）都在宿主侧，这里保持极薄，
 * 因为一段跑在浏览器里的 UI 不应该有能力把工具搞挂。
 *
 * 宿主以 CommonJS 工厂形式加载本文件；require 能拿到宿主模块（react / primitives）。
 */
window.__ModuleLoader__.load({
  id: 'dsh-tool-adb',
  factory: (require) => {
    var __modules = {};
    var __cache = {};

    __modules['index.js'] = function (require, module, exports) {
      'use strict';

      var PANEL_SRC = '/dsha-adb/panel';

      /**
       * 设置分区组件：一个撑满内容区的 iframe。
       * 任何异常都在这里兜住，绝不让设置界面因为 adb 面板白屏。
       */
      function AdbPanelSection() {
        try {
          var React = require('react');
          return React.createElement('iframe', {
            src: PANEL_SRC,
            title: 'ADB 管理',
            // 尽量不拖累设置页：面板自身已是非阻塞渲染，这里再让浏览器延迟挂载。
            loading: 'lazy',
            referrerPolicy: 'same-origin',
            style: {
              width: '100%',
              minHeight: '72vh',
              border: '0',
              borderRadius: '12px',
              background: 'transparent',
              display: 'block',
            },
          });
        } catch (cause) {
          return null;
        }
      }

      function apply(ctx) {
        ctx.slots.inject('settings.section', function () {
          return ctx.slots.register(
            {
              name: 'settings.section',
              id: 'adb',
              order: 20,
              label: function () {
                return 'ADB 管理';
              },
              inject: function () {
                return {};
              },
            },
            AdbPanelSection,
          );
        });
      }

      exports.inject = ['slots'];
      exports.apply = apply;
    };

    function __localRequire(id) {
      if (id.charCodeAt(0) !== 46) return require(id);
      id = id.slice(2);
      var cached = __cache[id];
      if (cached) return cached.exports;
      var module = { exports: {} };
      __cache[id] = module;
      __modules[id](__localRequire, module, module.exports);
      return module.exports;
    }

    var module = { exports: {} };
    __modules['index.js'](__localRequire, module, module.exports);
    return module.exports;
  },
});
