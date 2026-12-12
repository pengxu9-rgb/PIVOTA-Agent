<?php
// Synthetic guest-only discount on this isolated store's default website.
use Magento\Framework\App\Bootstrap;
use Magento\SalesRule\Model\Rule;
require '/var/www/html/app/bootstrap.php';
$om = Bootstrap::create(BP, $_SERVER)->getObjectManager();
$om->get(Magento\Framework\App\State::class)->setAreaCode('adminhtml');
$code = 'PIVOTA-SANDBOX';
if (!$om->create(Magento\SalesRule\Model\Coupon::class)->loadByCode($code)->getId()) {
    $rule = $om->create(Rule::class);
    $rule->setName('Pivota local checkout fixture')->setIsActive(1)
        ->setWebsiteIds([1])->setCustomerGroupIds([0])->setSortOrder(0)
        ->setSimpleAction('by_percent')->setDiscountAmount(10)
        ->setCouponType(Rule::COUPON_TYPE_SPECIFIC)->setCouponCode($code)->save();
}
