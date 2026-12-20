# SPDX-License-Identifier: MIT
#
# Generic online firmware upgrade backend for OpenWrt / ImmortalWrt.

include $(TOPDIR)/rules.mk

PKG_NAME:=wrtupdate
PKG_VERSION:=1.0.0
PKG_RELEASE:=1
PKG_LICENSE:=MIT
PKG_MAINTAINER:=AZhan <xigchn@163.com>

include $(INCLUDE_DIR)/package.mk

define Package/wrtupdate
  SECTION:=utils
  CATEGORY:=Utilities
  TITLE:=Generic online firmware upgrade backend
  URL:=https://github.com/iazhan/luci-app-wrtupdate
  PKGARCH:=all
  DEPENDS:=+ucode +ucode-mod-fs +ucode-mod-math +ucode-mod-uci +curl +ca-bundle
endef

define Package/wrtupdate/description
  Generic online firmware upgrade backend using GitHub Releases and standard
  sysupgrade. Supports filename, manifest and regex asset selection schemes
  with device normalization, SHA-256 verification and sysupgrade -T precheck.
endef

define Package/wrtupdate/conffiles
/etc/config/wrtupdate
endef

define Build/Compile
endef

define Package/wrtupdate/install
	$(INSTALL_DIR) $(1)/usr/sbin
	$(INSTALL_BIN) ./files/wrtupdate.uc $(1)/usr/sbin/wrtupdate
	$(INSTALL_DIR) $(1)/etc/init.d
	$(INSTALL_BIN) ./files/wrtupdate.init $(1)/etc/init.d/wrtupdate
	$(INSTALL_DIR) $(1)/etc/config
	$(INSTALL_CONF) ./files/wrtupdate.config $(1)/etc/config/wrtupdate
endef

define Package/wrtupdate/postinst
#!/bin/sh
[ -n "$${IPKG_INSTROOT}" ] || {
	[ -x /etc/init.d/wrtupdate ] && /etc/init.d/wrtupdate enable
}
exit 0
endef

define Package/wrtupdate/prerm
#!/bin/sh
[ -n "$${IPKG_INSTROOT}" ] || {
	[ -x /etc/init.d/wrtupdate ] && /etc/init.d/wrtupdate disable
}
exit 0
endef

$(eval $(call BuildPackage,wrtupdate))
