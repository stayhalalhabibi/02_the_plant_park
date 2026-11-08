import CategorySections from "./CategorySections";

function PestControl({ onCartUpdate, searchQuery = "" }) {
  return (
    <CategorySections
      selectedCategory="pest-control"
      onCartUpdate={onCartUpdate}
      searchQuery={searchQuery}
    />
  );
}

export default PestControl;